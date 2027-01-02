import RedisClient, { AnyRedisClientOptions } from ".";
import RedisCommandsQueue from "./commands-queue";
import { isIP } from "net";
import { lookup } from "dns/promises";
import assert from "node:assert";
import { setTimeout } from "node:timers/promises";
import { HandoffConnection, RedisTcpSocketOptions } from "./socket";
import diagnostics_channel from "node:diagnostics_channel";
import { RedisArgument, DEFAULT_RESP } from "../RESP/types";
import { publish, CHANNELS } from "./tracing";
import { ClientClosedError } from "../errors";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- variance markers for RedisClient generics
type RedisType = RedisClient<any, any, any, any, any>;

export const SMIGRATED_EVENT = "__SMIGRATED";

interface Address {
  host: string;
  port: number;
}

interface Destination {
  addr: Address;
  slots: (number | [number, number])[];
}

interface SMigratedEntry {
    source: Address;
    destinations: Destination[]
}

export interface SMigratedEvent {
  seqId: number,
  entries: SMigratedEntry[]
}

export const MAINTENANCE_EVENTS = {
  PAUSE_WRITING: "pause-writing",
  RESUME_WRITING: "resume-writing",
  TIMEOUTS_UPDATE: "timeouts-update",
} as const;

const PN = {
  MOVING: "MOVING",
  MIGRATING: "MIGRATING",
  MIGRATED: "MIGRATED",
  FAILING_OVER: "FAILING_OVER",
  FAILED_OVER: "FAILED_OVER",
  SMIGRATING: "SMIGRATING",
  SMIGRATED: "SMIGRATED",
};

export type DiagnosticsEvent = {
  type: string;
  timestamp: number;
  data?: object;
};

export const dbgMaintenance = (...args: unknown[]) => {
  if (!process.env.REDIS_DEBUG_MAINTENANCE) return;
  return console.log(new Date().toISOString().slice(11, 23), "[MNT]", ...args);
};

export const emitDiagnostics = (event: DiagnosticsEvent) => {
  if (!process.env.REDIS_EMIT_DIAGNOSTICS) return;

  const channel = diagnostics_channel.channel("redis.maintenance");
  channel.publish(event);
};

export interface MaintenanceUpdate {
  relaxedCommandTimeout?: number;
  relaxedSocketTimeout?: number;
}

export default class EnterpriseMaintenanceManager {
  #commandsQueue: RedisCommandsQueue;
  #options: AnyRedisClientOptions;
  #isMaintenance = 0;
  #client: RedisType;

  static setupDefaultMaintOptions(options: AnyRedisClientOptions) {
    if (options.maintNotifications === undefined) {
      options.maintNotifications =
        (options?.RESP ?? DEFAULT_RESP) === 3 ? "auto" : "disabled";
    }
    if (options.maintEndpointType === undefined) {
      options.maintEndpointType = "auto";
    }
    if (options.maintRelaxedSocketTimeout === undefined) {
      options.maintRelaxedSocketTimeout = 10000;
    }
    if (options.maintRelaxedCommandTimeout === undefined) {
      options.maintRelaxedCommandTimeout = 10000;
    }
  }

  static async getHandshakeCommand(
    options: AnyRedisClientOptions,
    clientId: string,
  ): Promise<
    | { cmd: Array<RedisArgument>; errorHandler: (error: Error) => void }
    | undefined
  > {
    if (options.maintNotifications === "disabled") return;

    // The client has already parsed `url` into `socket`. Do not parse it again:
    // `new URL` throws on unix:// URLs with credentials.
    const host = (options.socket as RedisTcpSocketOptions | undefined)?.host;

    if (!host) return;

    const tls = options.socket?.tls ?? false;

    const movingEndpointType = await determineEndpoint(tls, host, options);
    return {
      cmd: [
        "CLIENT",
        "MAINT_NOTIFICATIONS",
        "ON",
        "moving-endpoint-type",
        movingEndpointType,
      ],
      errorHandler: (error: Error) => {
        dbgMaintenance("handshake failed:", error);

        if (options.maintNotifications === "enabled") {
          publish(CHANNELS.ERROR, () => ({
            error,
            origin: 'client',
            internal: true,
            clientId,
          }));
          throw error;
        }

      },
    };
  }

  constructor(
    commandsQueue: RedisCommandsQueue,
    client: RedisType,
    options: AnyRedisClientOptions,
  ) {
    this.#commandsQueue = commandsQueue;
    this.#options = options;
    this.#client = client;

    this.#commandsQueue.addPushHandler(this.#onPush);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- heterogeneous push payload
  #onPush = (push: Array<any>): boolean => {
    dbgMaintenance("ONPUSH:", push.map(String));

    if (!Array.isArray(push) || !Object.values(PN).includes(String(push[0]))) {
      return false;
    }

    const type = String(push[0]);

    publish(CHANNELS.MAINTENANCE, () => ({
      notification: type,
      clientId: this.#client._clientId,
    }));

    emitDiagnostics({
      type,
      timestamp: Date.now(),
      data: {
        push: push.map(String),
      },
    });
    switch (type) {
      case PN.MOVING: {
        // [ 'MOVING', '17', '15', '54.78.247.156:12075' ]
        //             ^seq   ^after    ^new ip
        const afterSeconds = push[2];
        const url: string | null = push[3] ? String(push[3]) : null;
        dbgMaintenance("Received MOVING:", afterSeconds, url);
        this.#onMoving(afterSeconds, url);
        return true;
      }
      case PN.MIGRATING:
      case PN.SMIGRATING:
      case PN.FAILING_OVER: {
        dbgMaintenance("Received MIGRATING|SMIGRATING|FAILING_OVER");
        this.#onMigrating();
        return true;
      }
      case PN.MIGRATED:
      case PN.FAILED_OVER: {
        dbgMaintenance("Received MIGRATED|FAILED_OVER");
        this.#onMigrated();
        return true;
      }
      case PN.SMIGRATED: {
        dbgMaintenance("Received SMIGRATED");
        this.#onSMigrated(push);
        this.#onMigrated();  // Un-relax timeouts after slot migration completes
        return true;
      }
    }
    return false;
  };

  //  Queue:
  //     toWrite [ C D E ]
  //     waitingForReply [ A B ]   - aka In-flight commands
  //
  //  time: ---1-2---3-4-5-6---------------------------
  //
  //  1. [EVENT] MOVING PN received
  //  2. [ACTION] Pause writing and open a connection to the new endpoint
  //  3. [EVENT] New connection open
  //  4. [EVENT] In-flight commands on the old connection completed
  //  5. [ACTION] Close the old connection and reconnect on the new one: the
  //     client's own handshake runs there, then the commands that waited
  //
  // Handoffs run one at a time. A MOVING can arrive during a handshake: the
  // client's first one, a reconnect's, or the previous handoff's. It must start
  // from the connection that handshake makes ready, so it waits for `ready`.
  // If that connection fails first, the MOVING is dropped: the next connection
  // gets its own notification if the move still applies.
  #handoffs: Promise<void> = Promise.resolve();

  // Whether the connection that delivered a push becomes ready. Call it when
  // the push arrives.
  #deliveringConnectionReady(): Promise<boolean> {
    if (this.#client.isReady) return Promise.resolve(true);

    return new Promise(resolve => {
      const onReady = () => settle(true);
      const onFailed = () => settle(false);
      const settle = (ready: boolean) => {
        this.#client
          .off("ready", onReady)
          .off("reconnecting", onFailed)
          .off("end", onFailed)
          .off("terminated", onFailed);
        resolve(ready);
      };
      this.#client
        .once("ready", onReady)
        .once("reconnecting", onFailed)
        .once("end", onFailed)
        .once("terminated", onFailed);
    });
  }

  #onMoving = async (
    afterSeconds: number,
    url: string | null,
  ): Promise<void> => {
    // 1 [EVENT] MOVING PN received
    this.#onMigrating();
    const delivered = this.#deliveringConnectionReady();
    try {
      // The special value `none` indicates that the `MOVING` message doesn’t need
      // to contain an endpoint. Instead it contains the value `null` then. In
      // such a corner case, the client is expected to schedule a graceful
      // reconnect to its currently configured endpoint after half of the grace
      // period that was communicated by the server is over. Waiting outside the
      // queue keeps it from delaying a later MOVING.
      if (url === null) {
        assert(this.#options.maintEndpointType === "none");
        const waitTime = (afterSeconds * 1000) / 2;
        dbgMaintenance(`Wait for ${waitTime}ms`);
        await setTimeout(waitTime);
      }
      const handoff = this.#handoffs.then(async () => {
        if (!(await delivered)) {
          dbgMaintenance("The connection that sent MOVING failed before ready, skipping handoff");
          return;
        }
        return this.#handoff(url);
      });
      this.#handoffs = handoff.catch(() => {});
      await handoff;
    } catch (error) {
      // The client's own error handling already saw the failed connection.
      dbgMaintenance("Handoff failed:", error);
    } finally {
      this.#onMigrated();
    }
  };

  async #handoff(url: string | null): Promise<void> {
    if (this.#hasEnded()) {
      dbgMaintenance("Client has ended, skipping handoff");
      return;
    }

    let host: string;
    let port: number;
    if (url === null) {
      // read now: a handoff ahead in the queue may have changed it
      ({ host, port } = this.#getAddress());
    } else {
      const split = url.split(":");
      host = split[0];
      port = Number(split[1]);
    }

    // 2 [ACTION] Pause writing
    dbgMaintenance("Pausing writing of new commands to old socket");
    const epoch = this.#client.socketEpoch;
    this.#client._pause();

    dbgMaintenance(`Opening a connection to ${host}:${port}`);
    let connection: HandoffConnection;
    try {
      connection = await this.#client._openHandoffConnection(host, port);
    } catch (error) {
      // The old connection still serves until the move, so stay on it.
      this.#client._unpause();
      throw error;
    }
    // 3 [EVENT] New connection open

    dbgMaintenance(`Wait for all in-flight commands to complete`);
    // Also ends when the old connection fails: that flushes the in-flight commands.
    await this.#commandsQueue.waitForInflightCommandsToComplete();
    // 4 [EVENT] In-flight commands completed

    if (this.#hasEnded()) return this.#abortHandoff(connection);
    if (
      !connection.isAlive ||
      !this.#client.isReady ||
      this.#client.socketEpoch !== epoch ||
      this.#client._isConnecting
    ) {
      // Either the new connection failed, and the old one still serves until
      // the move, or the client is connecting again: its old connection
      // failed, or connect() followed a close() that is still draining.
      dbgMaintenance("A connection failed while waiting, keeping the old one");
      connection.destroy();
      this.#client._unpause();
      return;
    }

    // 5 [ACTION] Reconnect on the new connection. The client lifts the pause
    // once its handshake is written.
    dbgMaintenance("Handing off to the new connection");
    this.#setAddress(host, port);
    await this.#client._handoff(connection);
    dbgMaintenance("Handoff done");
    publish(CHANNELS.CONNECTION_HANDOFF, () => ({ clientId: this.#client._clientId }));
  }

  // Later duplicates and reconnects use the new endpoint.
  #setAddress(host: string, port: number) {
    if (this.#options.url) {
      const u = new URL(this.#options.url);
      u.hostname = host;
      u.port = String(port);
      this.#options.url = u.toString();
    }
    this.#options.socket = {
      ...this.#options.socket,
      host,
      port,
    };
  }

  // Destroyed, or its reconnectStrategy gave up, while the handoff awaited. A
  // client still draining after close() or QUIT has not ended: the handoff goes
  // ahead and the drain carries over to the new connection.
  #hasEnded() {
    return !this.#client.isOpen && !this.#client._isClosing;
  }

  // Handing off would reopen an ended client, with a connection nothing would
  // close. Nothing will write what is still queued either (writing was paused
  // for the handoff), so reject it.
  #abortHandoff(connection: HandoffConnection) {
    dbgMaintenance("Client has ended, dropping the handoff connection");
    connection.destroy();
    this.#commandsQueue.flushAll(new ClientClosedError());
    this.#client._unpause();
  }

  #onMigrating = () => {
    this.#isMaintenance++;
    if (this.#isMaintenance > 1) {
      dbgMaintenance(`Timeout relaxation already done`);
      return;
    }

    const update: MaintenanceUpdate = {
      relaxedCommandTimeout: this.#options.maintRelaxedCommandTimeout,
      relaxedSocketTimeout: this.#options.maintRelaxedSocketTimeout,
    };

    this.#client._maintenanceUpdate(update);
  };

  #onMigrated = () => {
    //ensure that #isMaintenance doesnt go under 0
    this.#isMaintenance = Math.max(this.#isMaintenance - 1, 0);
    if (this.#isMaintenance > 0) {
      dbgMaintenance(`Not ready to unrelax timeouts yet`);
      return;
    }

    const update: MaintenanceUpdate = {
      relaxedCommandTimeout: undefined,
      relaxedSocketTimeout: undefined,
    };

    this.#client._maintenanceUpdate(update);
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- heterogeneous push payload
  #onSMigrated = (push: any[]) => {
    const smigratedEvent = EnterpriseMaintenanceManager.parseSMigratedPush(push);
    dbgMaintenance(`emit smigratedEvent`, smigratedEvent);
    this.#client._handleSmigrated(smigratedEvent);
  }

  /**
   * Parses an SMIGRATED push message into a structured SMigratedEvent.
   *
   * SMIGRATED format:
   * - SMIGRATED, "seqid", followed by a list of N triplets:
   *     - source endpoint
   *     - target endpoint
   *     - comma separated list of slot ranges
   *
   * A source and a target endpoint may appear in multiple triplets.
   * There is no optimization of the source, dest, slot-range list in the SMIGRATED message.
   * The client code should read through the entire list of triplets in order to get a full
   * list of moved slots, or full list of sources and targets.
   *
   * Example:
   * [ 'SMIGRATED', 15, [ [ '127.0.0.1:6379', '127.0.0.2:6379', '123,456,789-1000' ], [ '127.0.0.3:6380', '127.0.0.4:6380', '124,457,300-500' ] ] ]
   *                ^seq     ^source1          ^destination1     ^slots                  ^source2          ^destination2    ^slots
   *
   * Result structure guarantees:
   * - Each source address appears in exactly one entry (entries are deduplicated by source)
   * - Within each entry, each destination address appears exactly once (destinations are deduplicated per source)
   * - Each destination contains the complete list of slots that moved from that source to that destination
   * - Note: The same destination address CAN appear under different sources (e.g., node X receives slots from both A and B)
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- heterogeneous push payload
  static parseSMigratedPush(push: any[]): SMigratedEvent {
    const map = new Map<string, Destination[]>();

    for (const [src, destination, slots] of push[2]) {
      const source = String(src);
      const [dHost, dPort] = String(destination).split(':');
      // `slots` could be mix of single slots and ranges, for example: 123,456,789-1000
      const parsedSlots = String(slots).split(',').map((singleOrRange): number | [number, number] => {
        const separatorIndex = singleOrRange.indexOf('-');
        if (separatorIndex === -1) {
          // Its single slot
          return Number(singleOrRange);
        }
        // Its range
        return [Number(singleOrRange.substring(0, separatorIndex)), Number(singleOrRange.substring(separatorIndex + 1))];
      });

      const destinations: Destination[] = map.get(source) ?? [];
      const dest = destinations.find(d => d.addr.host === dHost && d.addr.port === Number(dPort));
      if (dest) {
        // destination already exists, just add the slots
        dest.slots = dest.slots.concat(parsedSlots);
      } else {
        destinations.push({
          addr: {
            host: dHost,
            port: Number(dPort)
          },
          slots: parsedSlots
        });
      }
      map.set(source, destinations);
    }

    const entries: SMigratedEntry[] = [];
    for (const [src, destinations] of map.entries()) {
      const [host, port] = src.split(":");
      entries.push({
        source: {
          host,
          port: Number(port)
        },
        destinations
      });
    }

    return {
      seqId: push[1],
      entries
    };
  }

  #getAddress(): { host: string, port: number } {
    assert(this.#options.socket !== undefined);
    assert("host" in this.#options.socket);
    assert(typeof this.#options.socket.host === "string");
    const host = this.#options.socket.host;
    assert(typeof this.#options.socket.port === "number");
    const port = this.#options.socket.port;
    return { host, port };
  }
}


export type MovingEndpointType =
  | "auto"
  | "internal-ip"
  | "internal-fqdn"
  | "external-ip"
  | "external-fqdn"
  | "none";

function isPrivateIP(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) {
    const octets = ip.split(".").map(Number);
    return (
      octets[0] === 10 ||
      (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
      (octets[0] === 192 && octets[1] === 168)
    );
  }
  if (version === 6) {
    return (
      ip.startsWith("fc") || // Unique local
      ip.startsWith("fd") || // Unique local
      ip === "::1" || // Loopback
      ip.startsWith("fe80") // Link-local unicast
    );
  }
  return false;
}

async function determineEndpoint(
  tlsEnabled: boolean,
  host: string,
  options: AnyRedisClientOptions,
): Promise<MovingEndpointType> {
  assert(options.maintEndpointType !== undefined);
  if (options.maintEndpointType !== "auto") {
    dbgMaintenance(`Determine endpoint type: ${options.maintEndpointType}`);
    return options.maintEndpointType;
  }

  const ip = isIP(host) ? host : (await lookup(host, { family: 0 })).address;

  const isPrivate = isPrivateIP(ip);

  let result: MovingEndpointType;
  if (tlsEnabled) {
    result = isPrivate ? "internal-fqdn" : "external-fqdn";
  } else {
    result = isPrivate ? "internal-ip" : "external-ip";
  }

  dbgMaintenance(`Determine endpoint type: ${result}`);
  return result;
}
