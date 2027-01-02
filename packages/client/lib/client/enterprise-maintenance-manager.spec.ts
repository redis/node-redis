import assert from "node:assert";
import { createClient } from "../../";
import EnterpriseMaintenanceManager from "./enterprise-maintenance-manager";
import { EventEmitter, once } from "node:events";
import net, { createServer, type AddressInfo, type Socket } from "node:net";
import diagnostics_channel from "node:diagnostics_channel";
import { spy, stub } from "sinon";
import { setTimeout as sleep } from "node:timers/promises";

describe("EnterpriseMaintenanceManager does not prevent proper options parsing", () => {
  it("should not throw when initializing without options", async () => {
    const client = createClient();
    assert.doesNotThrow(async () => {
      //Expected to reject because there is no url or socket provided and there is no running server on localhost
      await assert.rejects(client.connect);
    });
  });

  it("should not throw when initializing without url/socket and with maint", async () => {
    const client = createClient({
      maintNotifications: "enabled",
      RESP: 3,
    });
    assert.doesNotThrow(async () => {
      //Expected to reject because there is no url or socket provided and there is no running server on localhost
      await assert.rejects(client.connect);
    });
  });
  it("should not throw when initializing with url and with maint", async () => {
    const client = createClient({
      maintNotifications: "enabled",
      RESP: 3,
      url: "redis://localhost:6379",
    });
    assert.doesNotThrow(async () => {
      //Expected to reject because there is no url or socket provided and there is no running server on localhost
      await assert.rejects(client.connect);
    });
  });

  it("should not throw when initializing with socket and with maint", async () => {
    const client = createClient({
      maintNotifications: "enabled",
      RESP: 3,
      socket: {
        host: "localhost",
        port: 6379,
      },
    });
    assert.doesNotThrow(async () => {
      //Expected to reject because there is no url or socket provided and there is no running server on localhost
      await assert.rejects(client.connect);
    });
  });

  it("should skip the handshake command for a unix:// url with credentials", async () => {
    const client = createClient({
      url: "unix://user:secret@/tmp/redis.sock",
    });
    assert.equal(client.options.maintNotifications, "auto");
    assert.equal(
      await EnterpriseMaintenanceManager.getHandshakeCommand(client.options, "client-id"),
      undefined,
    );
  });

  it("should take the endpoint type from the host in the url", async () => {
    for (const [url, type] of [
      ["redis://user:secret@10.0.0.1:6379", "internal-ip"],
      ["rediss://user:secret@8.8.8.8:6379", "external-fqdn"],
      ["redis://[::1]:6379", "internal-ip"],
    ]) {
      const client = createClient({ url });
      const command = await EnterpriseMaintenanceManager.getHandshakeCommand(client.options, "client-id");
      assert.equal(command?.cmd.at(-1), type, url);
    }
  });
});

/**
 * Tests for parseSMigratedPush function.
 *
 * RESP Protocol Data Format for SMIGRATED push notifications:
 * - The RESP decoder uses PUSH_TYPE_MAPPING which specifies Buffer for BLOB_STRING
 * - push[0]: Buffer containing "SMIGRATED" (blob string -> Buffer)
 * - push[1]: number (the sequence ID, decoded as JavaScript number)
 * - push[2]: Array of triplet arrays, where each triplet contains:
 *   - Buffer (source endpoint, e.g., "127.0.0.1:6379")
 *   - Buffer (destination endpoint, e.g., "127.0.0.2:6380")
 *   - Buffer (slots string, e.g., "123,456,789-1000")
 *
 * The parseSMigratedPush function uses String() to convert Buffer inputs,
 * so it handles both Buffer and string inputs correctly.
 */
describe("EnterpriseMaintenanceManager.parseSMigratedPush", () => {
  // Helper to create RESP-like push data with Buffer strings (matching actual decoder output)
  function createPush(seqId: number, triplets: [string, string, string][]): unknown[] {
    return [
      Buffer.from("SMIGRATED"),
      seqId,
      triplets.map(([src, dest, slots]) => [
        Buffer.from(src),
        Buffer.from(dest),
        Buffer.from(slots)
      ])
    ];
  }

  it("should parse a simple SMIGRATED push with single slot", () => {
    const push = createPush(15, [["127.0.0.1:6379", "127.0.0.2:6380", "123"]]);

    const result = EnterpriseMaintenanceManager.parseSMigratedPush(push);

    assert.strictEqual(result.seqId, 15);
    assert.strictEqual(result.entries.length, 1);
    assert.deepStrictEqual(result.entries[0].source, { host: "127.0.0.1", port: 6379 });
    assert.strictEqual(result.entries[0].destinations.length, 1);
    assert.deepStrictEqual(result.entries[0].destinations[0].addr, { host: "127.0.0.2", port: 6380 });
    assert.deepStrictEqual(result.entries[0].destinations[0].slots, [123]);
  });

  it("should parse a SMIGRATED push with slot range", () => {
    const push = createPush(20, [["127.0.0.1:6379", "127.0.0.2:6380", "100-200"]]);

    const result = EnterpriseMaintenanceManager.parseSMigratedPush(push);

    assert.strictEqual(result.seqId, 20);
    assert.strictEqual(result.entries.length, 1);
    assert.deepStrictEqual(result.entries[0].destinations[0].slots, [[100, 200]]);
  });

  it("should parse a SMIGRATED push with mixed slots and ranges", () => {
    const push = createPush(25, [["127.0.0.1:6379", "127.0.0.2:6380", "123,456,789-1000"]]);

    const result = EnterpriseMaintenanceManager.parseSMigratedPush(push);

    assert.strictEqual(result.seqId, 25);
    assert.deepStrictEqual(result.entries[0].destinations[0].slots, [123, 456, [789, 1000]]);
  });

  it("should parse a SMIGRATED push with multiple triplets from same source", () => {
    const push = createPush(30, [
      ["127.0.0.1:6379", "127.0.0.2:6380", "100-200"],
      ["127.0.0.1:6379", "127.0.0.3:6381", "300-400"]
    ]);

    const result = EnterpriseMaintenanceManager.parseSMigratedPush(push);

    assert.strictEqual(result.seqId, 30);
    assert.strictEqual(result.entries.length, 1);
    assert.deepStrictEqual(result.entries[0].source, { host: "127.0.0.1", port: 6379 });
    assert.strictEqual(result.entries[0].destinations.length, 2);
    assert.deepStrictEqual(result.entries[0].destinations[0].addr, { host: "127.0.0.2", port: 6380 });
    assert.deepStrictEqual(result.entries[0].destinations[0].slots, [[100, 200]]);
    assert.deepStrictEqual(result.entries[0].destinations[1].addr, { host: "127.0.0.3", port: 6381 });
    assert.deepStrictEqual(result.entries[0].destinations[1].slots, [[300, 400]]);
  });

  it("should parse a SMIGRATED push with multiple triplets to same destination (merges slots)", () => {
    const push = createPush(35, [
      ["127.0.0.1:6379", "127.0.0.2:6380", "100-200"],
      ["127.0.0.1:6379", "127.0.0.2:6380", "300,400"]
    ]);

    const result = EnterpriseMaintenanceManager.parseSMigratedPush(push);

    assert.strictEqual(result.seqId, 35);
    assert.strictEqual(result.entries.length, 1);
    assert.strictEqual(result.entries[0].destinations.length, 1);
    assert.deepStrictEqual(result.entries[0].destinations[0].slots, [[100, 200], 300, 400]);
  });

  it("should parse a SMIGRATED push with multiple sources", () => {
    const push = createPush(40, [
      ["127.0.0.1:6379", "127.0.0.2:6380", "100-200"],
      ["127.0.0.3:6381", "127.0.0.4:6382", "300-400"]
    ]);

    const result = EnterpriseMaintenanceManager.parseSMigratedPush(push);

    assert.strictEqual(result.seqId, 40);
    assert.strictEqual(result.entries.length, 2);

    const entry1 = result.entries.find(e => e.source.host === "127.0.0.1");
    const entry2 = result.entries.find(e => e.source.host === "127.0.0.3");

    assert.ok(entry1);
    assert.ok(entry2);
    assert.deepStrictEqual(entry1.source, { host: "127.0.0.1", port: 6379 });
    assert.deepStrictEqual(entry2.source, { host: "127.0.0.3", port: 6381 });
  });

  it("should handle string inputs for backwards compatibility", () => {
    // While the RESP decoder produces Buffers, the function should also handle
    // string inputs gracefully (e.g., for testing or alternative input sources)
    const push = [
      "SMIGRATED",
      45,
      [
        ["127.0.0.1:6379", "127.0.0.2:6380", "123,456"]
      ]
    ];

    const result = EnterpriseMaintenanceManager.parseSMigratedPush(push);

    assert.strictEqual(result.seqId, 45);
    assert.strictEqual(result.entries.length, 1);
    assert.deepStrictEqual(result.entries[0].source, { host: "127.0.0.1", port: 6379 });
    assert.deepStrictEqual(result.entries[0].destinations[0].slots, [123, 456]);
  });
});

describe("EnterpriseMaintenanceManager MOVING handoff", () => {
  // A minimal RESP3 server: an empty map for HELLO, +OK for anything else, and
  // like Redis it closes the connection after replying to QUIT.
  // With `holdHandshake` set, HELLO waits until releaseHandshake(); with
  // `holdPings`, PING waits until releasePings(); with `failHandshake`, HELLO
  // gets an error reply. `commands` lists the command names it received, with
  // the subcommand for CLIENT.
  // With `announceMovingTo`, a MOVING to that port goes out in the same write
  // as the reply to CLIENT MAINT_NOTIFICATIONS, the last handshake command.
  async function startFakeNode({
    holdHandshake = false,
    holdPings = false,
    failHandshake = false,
    announceMovingTo = undefined as number | undefined,
  } = {}) {
    const movingPush = (toPort: number) => {
      const url = `127.0.0.1:${toPort}`;
      return `>4\r\n$6\r\nMOVING\r\n:1\r\n:15\r\n$${url.length}\r\n${url}\r\n`;
    };
    const commands: string[] = [];
    const sockets = new Set<Socket>();
    const held: Array<() => void> = [];
    const heldPings: Array<() => void> = [];
    const events = new EventEmitter();
    const server = createServer(socket => {
      sockets.add(socket);
      events.emit("connection");
      socket.on("close", () => sockets.delete(socket));
      // a held reply can be written after the client went away
      socket.on("error", () => {});
      // While HELLO is held, later replies wait behind it, as Redis keeps order.
      let holding: Array<() => void> | undefined;
      const send = (reply: () => void) => {
        if (holding) holding.push(reply); else reply();
      };
      socket.on("data", chunk => {
        for (const command of chunk.toString().split("*").filter(part => /^\d+\r\n\$/.test(part))) {
          const parts = command.split("\r\n");
          const name = parts[2].toUpperCase();
          commands.push(name === "CLIENT" ? `${name} ${parts[4].toUpperCase()}` : name);
          if (/^\d+\r\n\$5\r\nHELLO/i.test(command)) {
            const reply = () => socket.write(failHandshake ? "-ERR handshake refused\r\n" : "%0\r\n");
            if (holdHandshake && !holding) {
              const queue = holding = [reply];
              held.push(() => {
                holding = undefined;
                for (const queued of queue) queued();
              });
              events.emit("handshake");
            } else {
              send(reply);
            }
          } else if (holdPings && /^\d+\r\n\$4\r\nPING/i.test(command)) {
            heldPings.push(() => socket.write("+OK\r\n"));
            events.emit("ping");
          } else if (/^\d+\r\n\$9\r\nSUBSCRIBE/i.test(command)) {
            const channel = command.split("\r\n")[4];
            send(() => socket.write(`>3\r\n$9\r\nsubscribe\r\n$${channel.length}\r\n${channel}\r\n:1\r\n`));
          } else if (/^\d+\r\n\$4\r\nQUIT/i.test(command)) {
            send(() => socket.end("+OK\r\n"));
          } else if (announceMovingTo !== undefined && commands.at(-1) === "CLIENT MAINT_NOTIFICATIONS") {
            const port = announceMovingTo;
            send(() => socket.write(`+OK\r\n${movingPush(port)}`));
          } else {
            send(() => socket.write("+OK\r\n"));
          }
        }
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return {
      port: (server.address() as AddressInfo).port,
      events,
      commands,
      openConnections: () => sockets.size,
      sendMoving(toPort: number) {
        for (const socket of sockets) {
          socket.write(movingPush(toPort));
        }
      },
      releaseHandshake() {
        for (const reply of held.splice(0)) reply();
      },
      releasePings() {
        holdPings = false;
        for (const reply of heldPings.splice(0)) reply();
      },
      dropConnections() {
        for (const socket of sockets) socket.destroy();
      },
      async close() {
        for (const socket of sockets) socket.destroy();
        server.close();
        await once(server, "close");
      },
    };
  }

  type FakeNode = Awaited<ReturnType<typeof startFakeNode>>;
  type Client = ReturnType<typeof createClient>;

  function raceSettled<T>(promise: Promise<T>, ms: number): Promise<T> {
    return Promise.race([
      promise,
      sleep(ms).then(() => { throw new Error(`still pending after ${ms}ms`); }),
    ]);
  }

  // Starts a MOVING handoff and runs `interrupt` while it waits for a PING that
  // the source holds, after the new connection opened. Then lets the handoff
  // finish and runs `afterRelease`.
  async function interruptHandoff(
    interrupt: (client: Client, source: FakeNode) => Promise<void>,
    afterRelease: () => Promise<void> = async () => {},
    reconnectStrategy: false | undefined = false,
  ) {
    const source = await startFakeNode({ holdPings: true });
    const target = await startFakeNode();
    const client = createClient({
      RESP: 3,
      maintNotifications: "enabled",
      socket: { host: "127.0.0.1", port: source.port, reconnectStrategy },
    });
    client.on("error", () => {});

    try {
      await client.connect();
      const pingHeld = once(source.events, "ping");
      client.ping().catch(() => {});
      await pingHeld;
      const targetConnected = once(target.events, "connection");
      source.sendMoving(target.port);
      await targetConnected;
      await sleep(10);

      await interrupt(client, source);
      source.releasePings();
      await afterRelease();

      // let the handoff finish; the server sees a close a moment later
      for (let i = 0; i < 50 && (i < 5 || target.openConnections() > 0); i++) {
        await sleep(10);
      }
      return { isOpen: client.isOpen, targetConnections: target.openConnections() };
    } finally {
      if (client.isOpen) client.destroy();
      await source.close();
      await target.close();
    }
  }

  it("does not reopen a client destroyed during the handoff", async () => {
    const { isOpen, targetConnections } = await interruptHandoff(async client => {
      client.destroy();
    });
    // before the fix the handoff swapped the new socket into the destroyed
    // client, which then held an open connection nothing would close
    assert.equal(isOpen, false);
    assert.equal(targetConnections, 0);
  });

  it("does not reopen a client whose reconnectStrategy gave up during the handoff", async () => {
    const { isOpen, targetConnections } = await interruptHandoff(async (client, source) => {
      const terminated = once(client, "terminated");
      source.dropConnections();
      await terminated;
    });
    assert.equal(isOpen, false);
    assert.equal(targetConnections, 0);
  });

  it("finishes commands queued before close() during the handoff, and closes", async () => {
    let ping: Promise<unknown> | undefined;
    let closed: Promise<void> | undefined;
    const { isOpen, targetConnections } = await interruptHandoff(async client => {
      // queued while the handoff has writing paused, then a graceful close
      ping = client.ping();
      closed = client.close();
    }, async () => {
      // the source keeps serving through the MOVING grace period
      assert.equal(await raceSettled(ping!, 1000), "OK");
      await raceSettled(closed!, 1000);
    });
    assert.equal(isOpen, false);
    assert.equal(targetConnections, 0);
  });

  // Same as a drop during close() without a handoff: what was still queued
  // rejects and close() settles.
  it("rejects commands queued before close() when the source goes away during the handoff, and closes", async () => {
    let ping: Promise<unknown> | undefined;
    let closed: Promise<void> | undefined;
    const { isOpen, targetConnections } = await interruptHandoff(async (client, source) => {
      ping = client.ping();
      ping.catch(() => {});
      closed = client.close();
      source.dropConnections();
    }, async () => {
      // matched by message: the client comes from the build, not these sources
      await assert.rejects(raceSettled(ping!, 1000), { message: "Socket closed unexpectedly" });
      await raceSettled(closed!, 1000);
    });
    assert.equal(isOpen, false);
    assert.equal(targetConnections, 0);
  });

  // connect() after a close() still draining starts a second connection, so the
  // handoff steps aside and both closes finish on the source.
  it("settles every close() still draining when connect() runs during the handoff", async () => {
    let ping: Promise<unknown> | undefined;
    let first: Promise<void> | undefined;
    let second: Promise<void> | undefined;
    const { targetConnections } = await interruptHandoff(async client => {
      ping = client.ping();
      first = client.close();
      // a close() still draining leaves the client free to connect again
      client.connect().catch(() => {});
      second = client.close();
    }, async () => {
      assert.equal(await raceSettled(ping!, 1000), "OK");
      await raceSettled(second!, 1000);
      await raceSettled(first!, 1000);
    });
    assert.equal(targetConnections, 0);
  });

  for (const reconnectStrategy of [false, undefined] as const) {
    it(`finishes commands queued before QUIT during the handoff, and closes (reconnectStrategy: ${reconnectStrategy ?? "default"})`, async () => {
      let ping: Promise<unknown> | undefined;
      let quit: Promise<unknown> | undefined;
      const { isOpen, targetConnections } = await interruptHandoff(async client => {
        ping = client.ping();
        quit = client.quit();
      }, async () => {
        assert.equal(await raceSettled(ping!, 1000), "OK");
        assert.equal(await raceSettled(quit!, 1000), "OK");
      }, reconnectStrategy);
      // with the default strategy, the server closing after QUIT must not be
      // taken for a failure and reconnect the client to the target
      assert.equal(isOpen, false);
      assert.equal(targetConnections, 0);
    });
  }

  for (const drain of [undefined, "close", "QUIT"] as const) {
    it(`keeps the old connection when the new one dies before the swap${drain ? `, and finishes ${drain}` : ""}`, async () => {
      // the source holds a PING so the handoff waits on an in-flight reply
      // after the new connection is up
      const source = await startFakeNode({ holdPings: true });
      const target = await startFakeNode();
      const client = createClient({
        RESP: 3,
        maintNotifications: "enabled",
        socket: { host: "127.0.0.1", port: source.port, reconnectStrategy: false },
      });
      client.on("error", () => {});
      const unhandled: unknown[] = [];
      const onUnhandled = (err: unknown) => unhandled.push(err);
      process.on("unhandledRejection", onUnhandled);

      try {
        await client.connect();
        const pingHeld = once(source.events, "ping");
        const ping = client.ping();
        await pingHeld;

        const targetConnected = once(target.events, "connection");
        source.sendMoving(target.port);
        await targetConnected;
        // let the new connection open, then kill it while the handoff still
        // waits on the held PING
        await sleep(50);
        target.dropConnections();
        for (let i = 0; target.openConnections() > 0 && i < 50; i++) {
          await sleep(10);
        }
        await sleep(20);

        // queued while the handoff has writing paused, so the queue is still
        // not empty when the in-flight PING completes and the swap runs
        const queued = client.ping();
        const drained = drain === undefined ? Promise.resolve() : drain === "close" ? client.close() : client.quit();
        source.releasePings();

        assert.equal(await raceSettled(ping, 1000), "OK");
        assert.equal(await raceSettled(queued, 1000), "OK");
        await raceSettled(drained, 1000);
        await sleep(20);
        // before the fix, installing the dead socket threw mid-swap and the
        // drain never settled
        assert.deepEqual(unhandled, []);
        assert.equal(target.openConnections(), 0);
        if (drain === undefined) {
          // still usable on the old connection
          assert.equal(client.isOpen, true);
          assert.equal(await raceSettled(client.ping(), 1000), "OK");
        } else {
          assert.equal(client.isOpen, false);
        }
      } finally {
        process.off("unhandledRejection", onUnhandled);
        if (client.isOpen) client.destroy();
        await source.close();
        await target.close();
      }
    });
  }

  // Pauses the client on a held PING, sends MOVING and waits for the target
  // connection, so whatever the caller queues next goes out after the switch.
  async function startHandoff(client: Client, source: FakeNode, target: FakeNode) {
    const pingHeld = once(source.events, "ping");
    const inFlight = client.ping();
    // some callers drop the source, which rejects it
    inFlight.catch(() => {});
    await pingHeld;
    const targetConnected = once(target.events, "connection");
    source.sendMoving(target.port);
    await targetConnected;
    await sleep(10);
    // wrapped, so awaiting this does not wait for the held reply
    return { inFlight };
  }

  it("ends a closing client once, when the new connection dies during the handshake", async () => {
    const source = await startFakeNode({ holdPings: true });
    const target = await startFakeNode({ holdHandshake: true });
    const client = createClient({
      RESP: 3,
      maintNotifications: "enabled",
      socket: { host: "127.0.0.1", port: source.port, reconnectStrategy: false },
    });
    let errors = 0;
    let ends = 0;
    client.on("error", () => errors++);
    client.on("end", () => ends++);

    try {
      await client.connect();
      await startHandoff(client, source, target);
      const queued = client.ping();
      queued.catch(() => {});
      const closed = client.close();
      errors = 0;
      const handshake = once(target.events, "handshake");
      source.releasePings();
      await handshake;
      target.dropConnections();

      await raceSettled(closed, 1000);
      await assert.rejects(raceSettled(queued, 1000));
      await sleep(20);
      assert.equal(client.isOpen, false);
      assert.equal(errors, 1);
      assert.equal(ends, 1);
    } finally {
      if (client.isOpen) client.destroy();
      await source.close();
      await target.close();
    }
  });

  it("ends a closing client when the new connection refuses the handshake", async () => {
    const source = await startFakeNode({ holdPings: true });
    const target = await startFakeNode({ failHandshake: true });
    const client = createClient({
      RESP: 3,
      maintNotifications: "enabled",
      socket: { host: "127.0.0.1", port: source.port, reconnectStrategy: false },
    });
    client.on("error", () => {});

    try {
      await client.connect();
      const { inFlight } = await startHandoff(client, source, target);
      const queued = client.ping();
      queued.catch(() => {});
      const closed = client.close();
      source.releasePings();

      assert.equal(await raceSettled(inFlight, 1000), "OK");
      await raceSettled(closed, 1000);
      // written right behind the handshake, as on any reconnect, so it settles
      // either way
      await raceSettled(queued.then(() => {}, () => {}), 1000);
      await sleep(20);
      assert.equal(client.isOpen, false);
      assert.equal(target.openConnections(), 0);
    } finally {
      if (client.isOpen) client.destroy();
      await source.close();
      await target.close();
    }
  });

  // The handshake first awaits the credentials; a command queued around the
  // switch still reaches the target after it.
  it("writes a command queued after the last in-flight reply behind the handshake", async () => {
    const source = await startFakeNode({ holdPings: true });
    const target = await startFakeNode();
    const client = createClient({
      RESP: 3,
      maintNotifications: "enabled",
      credentialsProvider: {
        type: "async-credentials-provider",
        credentials: async () => {
          await sleep(20);
          return { username: "user", password: "secret" };
        },
      },
      socket: { host: "127.0.0.1", port: source.port, reconnectStrategy: false },
    });
    client.on("error", () => {});

    try {
      await client.connect();
      const { inFlight } = await startHandoff(client, source, target);
      const set = inFlight.then(() => client.set("key", "value"));
      source.releasePings();

      assert.equal(await raceSettled(set, 1000), "OK");
      assert.equal(target.commands[0], "HELLO");
      assert.ok(target.commands.indexOf("SET") > 0);
    } finally {
      if (client.isOpen) client.destroy();
      await source.close();
      await target.close();
    }
  });

  // A write scheduled before the switch fires after it, while the handshake still
  // awaits the credentials. The pause must hold it back.
  it("holds a write scheduled before the switch until the handshake is written", async () => {
    const transport = new net.Socket();
    const moved = new net.Socket();
    const createConnection = stub(net, "createConnection");
    createConnection.onFirstCall().returns(transport);
    createConnection.onSecondCall().returns(moved);
    stub(transport, "write").returns(true);
    let written = "";
    stub(moved, "write").callsFake((chunk: unknown) => {
      written += String(chunk);
      return true;
    });
    let handshakes = 0;
    const client = createClient({
      RESP: 2,
      disableClientInfo: true,
      credentialsProvider: {
        type: "async-credentials-provider",
        // no AUTH on the first connection; the handoff's waits, then sends AUTH
        credentials: async () => {
          if (handshakes++ === 0) return {};
          await sleep(20);
          return { username: "user", password: "secret" };
        },
      },
    }).on("error", () => {});

    try {
      const connecting = client.connect();
      transport.emit("connect");
      await connecting;

      client._pause();
      const opening = client._openHandoffConnection("localhost", 6379);
      moved.emit("connect");
      const connection = await opening;
      client.set("key", "value").catch(() => {});
      client._handoff(connection).catch(() => {});

      await sleep(5);
      assert.equal(written, "", "nothing is written before the handshake");
      await sleep(40);
      assert.ok(written.includes("AUTH"));
      assert.ok(written.indexOf("AUTH") < written.indexOf("SET"));
    } finally {
      client.destroy();
      transport.destroy();
      moved.destroy();
      createConnection.restore();
    }
  });

  it("does not ping on a closing client after the handoff", async () => {
    const source = await startFakeNode({ holdPings: true });
    // holds the queued PING too, so the drain outlasts the ping interval
    const target = await startFakeNode({ holdPings: true });
    const client = createClient({
      RESP: 3,
      maintNotifications: "enabled",
      pingInterval: 20,
      socket: { host: "127.0.0.1", port: source.port, reconnectStrategy: false },
    });
    const errors: unknown[] = [];
    client.on("error", err => errors.push(err));

    try {
      await client.connect();
      await startHandoff(client, source, target);
      const queued = client.ping();
      const closed = client.close();
      const ready = new Promise(resolve => client.once("ready", resolve));
      source.releasePings();
      await raceSettled(ready, 1000);
      await sleep(60);
      target.releasePings();

      assert.equal(await raceSettled(queued, 1000), "OK");
      await raceSettled(closed, 1000);
      assert.deepEqual(errors, []);
    } finally {
      if (client.isOpen) client.destroy();
      await source.close();
      await target.close();
    }
  });

  it("follows a MOVING that arrives during the handoff's handshake", async () => {
    const first = await startFakeNode();
    const second = await startFakeNode({ holdHandshake: true });
    const third = await startFakeNode();
    const client = createClient({
      RESP: 3,
      maintNotifications: "enabled",
      socket: { host: "127.0.0.1", port: first.port, reconnectStrategy: false },
    });
    client.on("error", () => {});

    try {
      await client.connect();
      const handshake = once(second.events, "handshake");
      first.sendMoving(second.port);
      await handshake;
      // the handshake is written, so maintenance notifications are on; move on
      // before it completes
      const thirdConnected = once(third.events, "connection");
      second.sendMoving(third.port);
      second.releaseHandshake();
      await thirdConnected;
      await sleep(50);

      assert.equal(await raceSettled(client.ping(), 1000), "OK");
      assert.ok(third.commands.includes("PING"));
      assert.equal(second.openConnections(), 0);
    } finally {
      if (client.isOpen) client.destroy();
      await first.close();
      await second.close();
      await third.close();
    }
  });

  // The server announces a move in progress to a client that connects during it.
  it("follows a MOVING that arrives with the last handshake reply", async () => {
    const target = await startFakeNode();
    const source = await startFakeNode({ announceMovingTo: target.port });
    const client = createClient({
      RESP: 3,
      maintNotifications: "enabled",
      socket: { host: "127.0.0.1", port: source.port, reconnectStrategy: false },
    });
    client.on("error", () => {});

    try {
      await client.connect();
      await raceSettled(once(client, "ready"), 1000);
      await sleep(20);

      assert.equal(await raceSettled(client.ping(), 1000), "OK");
      assert.ok(target.commands.includes("PING"));
      assert.equal(target.openConnections(), 1);
      assert.equal(source.openConnections(), 0);
      assert.equal((client.options?.socket as { port?: number }).port, target.port);
    } finally {
      if (client.isOpen) client.destroy();
      await source.close();
      await target.close();
    }
  });

  it("drops a MOVING when its connection fails during the handshake", async () => {
    const source = await startFakeNode({ holdHandshake: true });
    const target = await startFakeNode();
    let targetConnections = 0;
    target.events.on("connection", () => targetConnections++);
    const client = createClient({
      RESP: 3,
      maintNotifications: "enabled",
      socket: { host: "127.0.0.1", port: source.port, reconnectStrategy: () => 10 },
    });
    client.on("error", () => {});

    try {
      const firstHandshake = once(source.events, "handshake");
      const connecting = client.connect();
      await firstHandshake;
      const secondHandshake = once(source.events, "handshake");
      source.sendMoving(target.port);
      await sleep(10);
      source.dropConnections();
      await secondHandshake;
      source.releaseHandshake();
      await raceSettled(connecting, 1000);
      await sleep(50);

      assert.equal(targetConnections, 0);
      assert.equal(await raceSettled(client.ping(), 1000), "OK");
      assert.ok(source.commands.includes("PING"));
    } finally {
      if (client.isOpen) client.destroy();
      await source.close();
      await target.close();
    }
  });

  type ClientOptions = NonNullable<Parameters<typeof createClient>[0]>;

  // Connects to a source node, runs `prepare`, then moves to a target node and
  // waits for the client to be ready there.
  async function handOff(
    options: ClientOptions = {},
    prepare: (client: Client) => Promise<unknown> = async () => {},
  ) {
    const source = await startFakeNode();
    const target = await startFakeNode();
    const client = createClient({
      RESP: 3,
      maintNotifications: "enabled",
      ...options,
      socket: { host: "127.0.0.1", port: source.port, reconnectStrategy: false, ...options.socket },
    }) as Client;
    client.on("error", () => {});
    await client.connect();
    await prepare(client);
    const ready = once(client, "ready");
    source.sendMoving(target.port);
    await raceSettled(ready, 1000);
    return {
      source,
      target,
      client,
      async cleanup() {
        if (client.isOpen) client.destroy();
        await source.close();
        await target.close();
      },
    };
  }

  const sessions: Array<{ name: string; options?: ClientOptions; prepare: (client: Client) => Promise<unknown>; command: string }> = [
    { name: "pub/sub subscriptions", prepare: client => client.subscribe("channel", () => {}), command: "SUBSCRIBE" },
    { name: "MONITOR", prepare: client => client.monitor(() => {}), command: "MONITOR" },
    { name: "the selected database", prepare: client => client.select(5), command: "SELECT" },
    { name: "client-side cache tracking", options: { clientSideCache: { ttl: 0, maxEntries: 10 } }, prepare: async () => {}, command: "CLIENT TRACKING" },
  ];
  for (const { name, options, prepare, command } of sessions) {
    it(`restores ${name} on the new connection`, async () => {
      const { target, cleanup } = await handOff(options, prepare);
      try {
        assert.ok(target.commands.includes(command), `target got [${target.commands.join(", ")}]`);
      } finally {
        await cleanup();
      }
    });
  }

  it("clears the client-side cache", async () => {
    const { client, target, cleanup } = await handOff(
      { clientSideCache: { ttl: 0, maxEntries: 10 } },
      async client => {
        await client.get("key");
        assert.equal(client.clientSideCache!.size(), 1);
      },
    );
    try {
      assert.equal(client.clientSideCache!.size(), 0);
      await client.get("key");
      assert.ok(target.commands.includes("GET"));
    } finally {
      await cleanup();
    }
  });

  it("keeps the new connection unref'ed", async () => {
    const unref = spy(net.Socket.prototype, "unref");
    try {
      const { target, cleanup } = await handOff({}, async client => client.unref());
      try {
        assert.ok(unref.thisValues.some(socket => (socket as net.Socket).remotePort === target.port));
      } finally {
        await cleanup();
      }
    } finally {
      unref.restore();
    }
  });

  it("reports connection events under the client's own id", async () => {
    const seen: Array<{ channel: string; clientId: string; value?: number }> = [];
    const channels = ["node-redis:connection:ready", "node-redis:connection:closed", "node-redis:connection:relaxed-timeout"];
    const listeners = channels.map(channel => {
      const listener = (message: unknown) => seen.push({ channel, ...(message as { clientId: string; value?: number }) });
      diagnostics_channel.subscribe(channel, listener);
      return () => diagnostics_channel.unsubscribe(channel, listener);
    });
    try {
      const { client, cleanup } = await handOff();
      try {
        // the relaxed timeout is restored after `ready`, a few microtasks later
        await sleep(10);
        // only this client publishes during the test
        assert.ok(seen.every(event => event.clientId === client._clientId));
        assert.equal(seen.filter(event => event.channel.endsWith("ready")).length, 2);
        assert.equal(seen.filter(event => event.channel.endsWith("closed")).length, 1);
        const relaxed = seen.filter(event => event.channel.endsWith("relaxed-timeout"));
        assert.equal(relaxed.reduce((sum, event) => sum + event.value!, 0), 0);
      } finally {
        await cleanup();
      }
    } finally {
      for (const unsubscribe of listeners) unsubscribe();
    }
  });

  // #3705
  it("reconnects to the new endpoint after a handoff", async () => {
    const { client, target, cleanup } = await handOff({ socket: { reconnectStrategy: 20 } });
    try {
      // not once(): it rejects on the `error` the drop emits first
      const ready = new Promise(resolve => client.once("ready", resolve));
      target.dropConnections();
      await raceSettled(ready, 1000);
      assert.equal(await raceSettled(client.ping(), 1000), "OK");

      client.destroy();
      await raceSettled(client.connect(), 1000);
      assert.equal(await raceSettled(client.ping(), 1000), "OK");
      await sleep(10);
      assert.equal(target.openConnections(), 1);
    } finally {
      await cleanup();
    }
  });

  it("stays on the old connection when the new endpoint refuses the connection", async () => {
    const source = await startFakeNode();
    const dead = await startFakeNode();
    const deadPort = dead.port;
    await dead.close();
    const client = createClient({
      RESP: 3,
      maintNotifications: "enabled",
      socket: { host: "127.0.0.1", port: source.port, reconnectStrategy: false },
    });
    client.on("error", () => {});
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);

    try {
      await client.connect();
      source.sendMoving(deadPort);
      await sleep(100);
      assert.equal(await raceSettled(client.ping(), 1000), "OK");
      assert.deepEqual(unhandled, []);
      assert.equal((client.options!.socket as { port: number }).port, source.port);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      if (client.isOpen) client.destroy();
      await source.close();
    }
  });

  it("reconnects and serves when the old connection drops while writes are paused", async () => {
    const source = await startFakeNode({ holdPings: true });
    const target = await startFakeNode();
    const client = createClient({
      RESP: 3,
      maintNotifications: "enabled",
      socket: { host: "127.0.0.1", port: source.port, reconnectStrategy: 20 },
    });
    client.on("error", () => {});

    try {
      await client.connect();
      await startHandoff(client, source, target);
      const ready = new Promise(resolve => client.once("ready", resolve));
      source.dropConnections();
      await raceSettled(ready, 1000);
      source.releasePings();
      assert.equal(await raceSettled(client.ping(), 1000), "OK");
      await sleep(20);
      assert.equal(target.openConnections(), 0);
    } finally {
      if (client.isOpen) client.destroy();
      await source.close();
      await target.close();
    }
  });

  it("ends once when destroyed during the new connection's handshake", async () => {
    const source = await startFakeNode();
    const target = await startFakeNode({ holdHandshake: true });
    const client = createClient({
      RESP: 3,
      maintNotifications: "enabled",
      socket: { host: "127.0.0.1", port: source.port, reconnectStrategy: false },
    });
    client.on("error", () => {});
    let ends = 0;
    client.on("end", () => ends++);

    try {
      await client.connect();
      const handshake = once(target.events, "handshake");
      source.sendMoving(target.port);
      await handshake;
      client.destroy();
      target.releaseHandshake();
      await sleep(50);
      assert.equal(ends, 1);
      assert.equal(client.isOpen, false);
      assert.equal(target.openConnections(), 0);
    } finally {
      if (client.isOpen) client.destroy();
      await source.close();
      await target.close();
    }
  });

  it("with disableOfflineQueue, keeps paused commands and rejects new ones during the handshake", async () => {
    const source = await startFakeNode({ holdPings: true });
    const target = await startFakeNode({ holdHandshake: true });
    const client = createClient({
      RESP: 3,
      maintNotifications: "enabled",
      disableOfflineQueue: true,
      socket: { host: "127.0.0.1", port: source.port, reconnectStrategy: false },
    });
    client.on("error", () => {});

    try {
      await client.connect();
      await startHandoff(client, source, target);
      const paused = client.ping();
      const handshake = once(target.events, "handshake");
      source.releasePings();
      await handshake;
      await assert.rejects(client.ping(), { message: "The client is offline" });
      target.releaseHandshake();
      assert.equal(await raceSettled(paused, 1000), "OK");
    } finally {
      if (client.isOpen) client.destroy();
      await source.close();
      await target.close();
    }
  });

  // Backpressure can stop a write after MULTI. The rest of that transaction must
  // not reach the new connection, where no MULTI started.
  it("rejects the unwritten rest of a transaction cut off before the switch", async () => {
    const transport = new net.Socket();
    const moved = new net.Socket();
    const createConnection = stub(net, "createConnection");
    createConnection.onFirstCall().returns(transport);
    createConnection.onSecondCall().returns(moved);
    let needDrain = false;
    Object.defineProperty(transport, "writableNeedDrain", { get: () => needDrain, configurable: true });
    stub(transport, "write").callsFake(() => {
      needDrain = true;
      return true;
    });
    let written = "";
    stub(moved, "write").callsFake((chunk: unknown) => {
      written += String(chunk);
      return true;
    });
    const client = createClient({ RESP: 2, disableClientInfo: true }).on("error", () => {});

    try {
      const connecting = client.connect();
      transport.emit("connect");
      await connecting;
      needDrain = false;

      const exec = client.multi().set("key", "value").exec();
      exec.catch(() => {});
      await sleep(5);
      // MULTI went out alone; its reply arrives before the handoff switches
      client._pause();
      transport.emit("data", Buffer.from("+OK\r\n"));
      const opening = client._openHandoffConnection("localhost", 6379);
      moved.emit("connect");
      await client._handoff(await opening);
      needDrain = false;

      await assert.rejects(raceSettled(exec, 1000));
      await sleep(5);
      assert.ok(!written.includes("SET") && !written.includes("EXEC"), written);
    } finally {
      client.destroy();
      transport.destroy();
      moved.destroy();
      createConnection.restore();
    }
  });
});
