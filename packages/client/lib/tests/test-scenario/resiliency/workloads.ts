import assert from "node:assert";
import diagnostics_channel from "node:diagnostics_channel";
import { lookup } from "node:dns/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { createClient, createCluster } from "../../../..";
import type { ScenarioEnvironment } from "./environment";
import type { ClientKind } from "./matrix";

/**
 * The members of a standalone or cluster client that the suite uses. Each
 * command rejects as the client's command does.
 */
export interface ScenarioClient {
  readonly isOpen: boolean;
  connect(): Promise<unknown>;
  destroy(): void;
  on(event: string, listener: (...args: Array<unknown>) => void): unknown;
  /** Creates a client of the same type and options, not connected. */
  duplicate(overrides?: object): ScenarioClient;
  set(key: string, value: string): Promise<unknown>;
  get(key: string): Promise<string | null>;
  rPush(key: string, element: string): Promise<unknown>;
  blPop(key: string, timeout: number): Promise<{ element: string } | null>;
  publish(channel: string, message: string): Promise<unknown>;
  subscribe(channel: string, listener: (message: string) => void): Promise<unknown>;
  pSubscribe(pattern: string, listener: (message: string) => void): Promise<unknown>;
  /** Standalone client only. */
  ping?(): Promise<unknown>;
  /** Standalone client only. */
  readonly options?: { socket?: object };
  /** Cluster client only. */
  readonly _options?: { defaults?: { socket?: object } };
  /** Cluster client only. */
  readonly masters?: ReadonlyArray<{ address: string }>;
  /** Cluster client only: the shard of each slot. */
  readonly slots?: ReadonlyArray<{ master: { address: string } } | undefined>;
}

/** One type of client activity that runs through a fault. */
export interface Workload {
  /**
   * Starts traffic on `client`. Resolves when traffic is confirmed.
   * @throws {Error} When traffic does not start
   */
  start(client: ScenarioClient): Promise<void>;
  /**
   * Asserts that the workload works again.
   * @param deadline `Date.now()` time before which each condition must hold
   * @throws {Error} When a condition does not hold before `deadline`
   */
  assertRecovered(deadline: number): Promise<void>;
  /**
   * Asserts that no command sent before the call stays unanswered. A blocking
   * command gets its own timeout on top of `deadline`.
   * @param deadline `Date.now()` time at which each command must have ended
   * @throws {Error} When a command is unanswered at `deadline`
   */
  settle(deadline: number): Promise<void>;
  /** Stops traffic and closes the connections the workload opened. */
  stop(): Promise<void>;
}

/** A value read one time before the fault and one time after it started. */
export interface Snapshots<T> {
  before?: T;
  after?: T;
}

const SOCKET_TIMEOUT_MS = 5000;
const COMMAND_TIMEOUT_MS = 2000;

const BLPOP_TIMEOUT_S = 20;
/**
 * The socket timeout of the blocking connection. It must exceed
 * {@link BLPOP_TIMEOUT_S}, or a `BLPOP` with no data ends in a socket timeout;
 * it must exist, or a silent connection makes the command hang past its own
 * timeout. `environment.ts:NETWORK_BLOCK_S` must exceed it, or the network
 * block ends before the blocked command fails.
 */
export const BLOCKING_SOCKET_TIMEOUT_MS = 30_000;

// A cluster client reports the events of its nodes under the second name.
const RECONNECT_EVENTS = ["reconnecting", "node-reconnecting"];

const START_LIMIT_MS = 30_000;
const PAUSE_MS = 100;

/**
 * Creates a client for the database of `environment`, not connected:
 * maintenance notifications off, RESP 3, and short connect, socket and command
 * timeouts so that no command can wait through a fault. It reconnects with no
 * limit.
 */
export function createScenarioClient(
  environment: ScenarioEnvironment,
  clientKind: ClientKind
): ScenarioClient {
  const { host, port, username, password, tls } = environment.connection;
  const options = {
    username,
    password,
    maintNotifications: "disabled" as const,
    socket: {
      connectTimeout: 2000,
      socketTimeout: SOCKET_TIMEOUT_MS,
      reconnectStrategy: (retries: number) => Math.min(50 + retries * 50, 500),
      ...(tls && { tls: true as const })
    }
  };
  const shared = { RESP: 3 as const, commandOptions: { timeout: COMMAND_TIMEOUT_MS } };
  const client = clientKind === "cluster"
    ? createCluster({ ...shared, rootNodes: [{ socket: { host, port } }], defaults: options })
    : createClient({ ...shared, ...options, socket: { ...options.socket, host, port } });
  return client as unknown as ScenarioClient;
}

/**
 * Records what the clients of one test report: reconnects, errors,
 * maintenance notifications, and the topology before and after the fault.
 */
export class Observation {
  /** Number of reconnect attempts of all watched clients. */
  reconnects = 0;
  /** Number of reconnect attempts of the root client alone. */
  rootReconnects = 0;
  /** Number of maintenance notifications. Stays 0 when the feature is off. */
  maintenanceEvents = 0;
  /** Errors of commands and of the clients' error events, with the `Date.now()` time. */
  readonly errors: Array<{ error: unknown; at: number }> = [];
  /** Sorted master addresses. Cluster client only. */
  readonly masterAddresses: Snapshots<Array<string>> = {};
  /** The master address of each slot. Cluster client only. */
  readonly slotOwners: Snapshots<Array<string | undefined>> = {};
  /** Sorted addresses the database host resolves to. Standalone client only. */
  readonly resolvedAddresses: Snapshots<Array<string>> = {};
  /** The value of the last acknowledged write of each key. */
  readonly ackedWrites = new Map<string, string>();

  readonly #client: ScenarioClient;
  readonly #host: string;
  readonly #onMaintenance = () => {
    this.maintenanceEvents++;
  };

  /**
   * @param client The root client of the test; it is watched
   * @param host The host name of the database
   */
  constructor(client: ScenarioClient, host: string) {
    this.#client = client;
    this.#host = host;
    // The client publishes maintenance diagnostics only when this is set.
    process.env.REDIS_EMIT_DIAGNOSTICS ??= "true";
    diagnostics_channel.subscribe("redis.maintenance", this.#onMaintenance);
    this.watch(client);
    for (const event of RECONNECT_EVENTS) {
      client.on(event, () => {
        this.rootReconnects++;
      });
    }
  }

  /** Records the reconnects and the error events of `client` from now on. */
  watch(client: ScenarioClient): void {
    for (const event of RECONNECT_EVENTS) {
      client.on(event, () => {
        this.reconnects++;
      });
    }
    for (const event of ["error", "node-error"]) {
      client.on(event, error => this.recordError(error));
    }
  }

  /** Records one error of a command. */
  recordError(error: unknown): void {
    this.errors.push({ error, at: Date.now() });
  }

  /**
   * Reads the topology as the server reports it now: the slot map of a cluster,
   * or the addresses the database host resolves to.
   * @throws {Error} When the cluster does not answer or the host does not resolve
   */
  async snapshot(phase: keyof Snapshots<unknown>): Promise<void> {
    if (!this.#client.masters) {
      const addresses = await lookup(this.#host, { all: true });
      this.resolvedAddresses[phase] = addresses.map(({ address }) => address).sort();
      return;
    }

    // A new client: the client under test learns of a change only when a
    // command is redirected, so its slot map can be stale.
    const probe = this.#client.duplicate();
    probe.on("error", () => {});
    try {
      await within(Date.now() + SOCKET_TIMEOUT_MS, probe.connect(), "the topology probe did not connect");
      this.masterAddresses[phase] = probe.masters!.map(master => master.address).sort();
      this.slotOwners[phase] = probe.slots!.map(shard => shard?.master.address);
    } finally {
      if (probe.isOpen) probe.destroy();
    }
  }

  /** Stops the recording of maintenance notifications. */
  close(): void {
    diagnostics_channel.unsubscribe("redis.maintenance", this.#onMaintenance);
  }
}

/**
 * Resolves as `promise` does, or rejects when `promise` is pending at `deadline`.
 * @param deadline A `Date.now()` time
 * @param message The message of the rejection
 */
export async function within<T>(deadline: number, promise: Promise<T>, message: string): Promise<T> {
  const timer = new AbortController();
  try {
    return await Promise.race([
      promise,
      sleep(Math.max(0, deadline - Date.now()), undefined, { signal: timer.signal }).then(() => {
        throw new Error(message);
      })
    ]);
  } finally {
    timer.abort();
  }
}

async function until(condition: () => boolean, deadline: number, message: string): Promise<void> {
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(message);
    await sleep(25);
  }
}

const FAILED = Symbol("failed");

/** Sends commands, records their errors, and knows which ones are unanswered. */
abstract class Traffic {
  protected running = false;
  readonly #pending = new Set<Promise<unknown>>();

  constructor(protected readonly observation: Observation) {}

  /** Resolves to the reply, or to `FAILED` after it recorded the error. */
  protected async send<T>(command: () => Promise<T>): Promise<T | typeof FAILED> {
    const reply = Promise.resolve().then(command);
    this.#pending.add(reply);
    try {
      return await reply;
    } catch (error) {
      // After stop, a command fails because its connection was closed on purpose.
      if (this.running) this.observation.recordError(error);
      return FAILED;
    } finally {
      this.#pending.delete(reply);
    }
  }

  settle(deadline: number): Promise<void> {
    return within(
      deadline,
      Promise.allSettled([...this.#pending]).then(() => {}),
      "a command sent during the fault was not answered within the recovery limit"
    );
  }
}

// Spread over the slots, so that a cluster client sends to each master.
const KEYS = [
  "rsl:11kv:1000", "rsl:osy:2000", "rsl:jn6:3000", "rsl:l00:4000",
  "rsl:4ez:5000", "rsl:4ek:6000", "rsl:9vn:7000", "rsl:dw1:8000",
  "rsl:9zi:9000", "rsl:4vl:10000", "rsl:utl:11000", "rsl:lyo:12000",
  "rsl:jzn:13000", "rsl:14uc:14000", "rsl:mz:15000", "rsl:d0v:16000"
];

class Regular extends Traffic implements Workload {
  #client!: ScenarioClient;
  #loop?: Promise<void>;
  #sequence = 0;
  #cleanPassStartedAt = 0;

  async start(client: ScenarioClient): Promise<void> {
    this.#client = client;
    this.running = true;
    this.#loop = this.#run();
    await until(
      () => this.#cleanPassStartedAt > 0,
      Date.now() + START_LIMIT_MS,
      "no SET/GET pass succeeded before the fault"
    );
  }

  async #run(): Promise<void> {
    while (this.running) {
      const startedAt = Date.now();
      let clean = true;
      for (const key of KEYS) {
        const value = String(++this.#sequence);
        clean = await this.send(() => this.#client.set(key, value)) !== FAILED;
        if (!clean) break;
        this.observation.ackedWrites.set(key, value);
        clean = await this.send(() => this.#client.get(key)) !== FAILED;
        if (!clean) break;
      }
      if (clean) this.#cleanPassStartedAt = startedAt;
      await sleep(PAUSE_MS);
    }
  }

  async assertRecovered(deadline: number): Promise<void> {
    const calledAt = Date.now();
    await until(
      () => this.#cleanPassStartedAt >= calledAt,
      deadline,
      "no SET/GET pass succeeded within the recovery limit"
    );
    for (const [key, acked] of this.observation.ackedWrites) {
      const value = await within(deadline, this.#client.get(key), `GET ${key} was not answered within the recovery limit`);
      // Values count up. A later value is correct: the server can apply a write
      // whose reply the fault dropped. An earlier value is a lost write.
      assert.ok(
        Number(value) >= Number(acked),
        `an acknowledged write was lost: ${key} was ${acked}, read ${value}`
      );
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    await this.#loop;
  }
}

const CHANNELS = ["rsl:channel:1", "rsl:channel:2"];
const PATTERN = "rsl:pattern:*";
const SUBSCRIPTIONS = [...CHANNELS, PATTERN];
const PUBLISH_TO = [...CHANNELS, "rsl:pattern:1"];

class PubSub extends Traffic implements Workload {
  #subscriber?: ScenarioClient;
  #loop?: Promise<void>;
  #sequence = 0;
  // Subscription to the highest message number it received.
  readonly #received = new Map<string, number>();

  async start(client: ScenarioClient): Promise<void> {
    this.running = true;
    const subscriber = this.#subscriber = client.duplicate();
    this.observation.watch(subscriber);
    await subscriber.connect();

    const record = (subscription: string) => (message: string) => {
      this.#received.set(subscription, Math.max(Number(message), this.#received.get(subscription) ?? 0));
    };
    for (const channel of CHANNELS) {
      await subscriber.subscribe(channel, record(channel));
    }
    await subscriber.pSubscribe(PATTERN, record(PATTERN));

    this.#loop = this.#publish(client);
    await this.#receivedAfter(0, Date.now() + START_LIMIT_MS, "before the fault");
  }

  async #publish(client: ScenarioClient): Promise<void> {
    while (this.running) {
      const message = String(++this.#sequence);
      await Promise.all(PUBLISH_TO.map(channel => this.send(() => client.publish(channel, message))));
      await sleep(PAUSE_MS);
    }
  }

  #receivedAfter(sequence: number, deadline: number, when: string): Promise<void> {
    return until(
      () => SUBSCRIPTIONS.every(subscription => (this.#received.get(subscription) ?? 0) > sequence),
      deadline,
      `a subscription received no message ${when}`
    );
  }

  assertRecovered(deadline: number): Promise<void> {
    // Only messages published from now on count: one published while the
    // subscriber was disconnected is lost by design.
    return this.#receivedAfter(this.#sequence, deadline, "within the recovery limit");
  }

  async stop(): Promise<void> {
    this.running = false;
    await this.#loop;
    if (this.#subscriber?.isOpen) this.#subscriber.destroy();
  }
}

const LIST = "rsl:list";

class Blocking extends Traffic implements Workload {
  #client!: ScenarioClient;
  #blocker?: ScenarioClient;
  #loop?: Promise<void>;
  #keepAlive?: NodeJS.Timeout;
  readonly #popped: Array<string> = [];

  async start(client: ScenarioClient): Promise<void> {
    this.#client = client;
    this.running = true;

    const socket = { ...(client.options ?? client._options?.defaults)?.socket, socketTimeout: BLOCKING_SOCKET_TIMEOUT_MS };
    const blocker = this.#blocker = client.duplicate({
      commandOptions: { timeout: undefined },
      ...(client._options ? { defaults: { ...client._options.defaults, socket } } : { socket })
    });
    this.observation.watch(blocker);
    await blocker.connect();

    // An idle root client reaches its socket timeout and reconnects with no
    // fault, which spoils the reconnect count and the timeout check.
    this.#keepAlive = setInterval(() => {
      void this.send(() => client.ping?.() ?? Promise.all(KEYS.map(key => client.get(key))));
    }, 1000);

    this.#loop = this.#run(blocker);
  }

  async #run(blocker: ScenarioClient): Promise<void> {
    while (this.running) {
      const reply = await this.send(() => blocker.blPop(LIST, BLPOP_TIMEOUT_S));
      if (reply === FAILED) await sleep(PAUSE_MS);
      else if (reply) this.#popped.push(reply.element);
    }
  }

  async assertRecovered(deadline: number): Promise<void> {
    // A new value for each attempt: the server can apply a push that failed.
    for (let attempt = 0; ; attempt++) {
      const value = `${Date.now()}-${attempt}`;
      if (await this.send(() => this.#client.rPush(LIST, value)) !== FAILED) {
        await until(
          () => this.#popped.includes(value),
          deadline,
          "BLPOP did not return the pushed value within the recovery limit"
        );
        assert.equal(
          this.#popped.filter(popped => popped === value).length,
          1,
          "BLPOP returned the pushed value more than one time"
        );
        return;
      }
      if (Date.now() > deadline) throw new Error("RPUSH did not succeed within the recovery limit");
      await sleep(PAUSE_MS);
    }
  }

  settle(deadline: number): Promise<void> {
    return super.settle(deadline + BLPOP_TIMEOUT_S * 1000);
  }

  async stop(): Promise<void> {
    this.running = false;
    clearInterval(this.#keepAlive);
    if (this.#blocker?.isOpen) this.#blocker.destroy();
    await this.#loop;
  }
}

class Mixed implements Workload {
  readonly #members: Record<string, Workload>;

  constructor(observation: Observation) {
    this.#members = {
      regular: new Regular(observation),
      pubsub: new PubSub(observation),
      blocking: new Blocking(observation)
    };
  }

  start(client: ScenarioClient): Promise<void> {
    return this.#all(member => member.start(client));
  }

  assertRecovered(deadline: number): Promise<void> {
    return this.#all(member => member.assertRecovered(deadline));
  }

  settle(deadline: number): Promise<void> {
    return this.#all(member => member.settle(deadline));
  }

  stop(): Promise<void> {
    return this.#all(member => member.stop());
  }

  // Each member runs to its end, so that a failure in one does not hide the result of the others.
  async #all(call: (member: Workload) => Promise<void>): Promise<void> {
    const names = Object.keys(this.#members);
    const results = await Promise.allSettled(names.map(name => call(this.#members[name])));
    const failures = results.flatMap((result, index) =>
      result.status === "rejected" ? [`${names[index]}: ${result.reason?.message ?? result.reason}`] : []
    );
    if (failures.length > 0) throw new Error(failures.join("; "));
  }
}

/**
 * Creates the regular workload: `SET` then `GET` on keys spread over the slots.
 * Recovered means a full pass succeeds and each acknowledged write can be read.
 */
export const regular = (observation: Observation): Workload => new Regular(observation);

/**
 * Creates the Pub/Sub workload: one subscriber with two channels and one
 * pattern, and a publisher on the root client. Recovered means each
 * subscription receives a new message with no new subscribe call.
 */
export const pubsub = (observation: Observation): Workload => new PubSub(observation);

/**
 * Creates the blocking workload: `BLPOP` in a loop on its own connection.
 * Recovered means a `BLPOP` returns a newly pushed value one time.
 */
export const blocking = (observation: Observation): Workload => new Blocking(observation);

/**
 * Creates the mixed workload: the regular, Pub/Sub and blocking workloads at
 * the same time from one root client. Each member reports each workload that
 * failed.
 */
export const mixed = (observation: Observation): Workload => new Mixed(observation);
