import assert from "node:assert";
import { createClient } from "../../";
import EnterpriseMaintenanceManager from "./enterprise-maintenance-manager";
import { EventEmitter, once } from "node:events";
import { createServer, type AddressInfo, type Socket } from "node:net";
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
  // `holdPings`, PING waits until releasePings().
  async function startFakeNode({ holdHandshake = false, holdPings = false } = {}) {
    const sockets = new Set<Socket>();
    const held: Array<() => void> = [];
    const heldPings: Array<() => void> = [];
    const events = new EventEmitter();
    const server = createServer(socket => {
      sockets.add(socket);
      events.emit("connection");
      socket.on("close", () => sockets.delete(socket));
      socket.on("data", chunk => {
        for (const command of chunk.toString().split("*").filter(part => /^\d+\r\n\$/.test(part))) {
          if (/^\d+\r\n\$5\r\nHELLO/i.test(command)) {
            const reply = () => socket.write("%0\r\n");
            if (holdHandshake) {
              held.push(reply);
              events.emit("handshake");
            } else {
              reply();
            }
          } else if (holdPings && /^\d+\r\n\$4\r\nPING/i.test(command)) {
            heldPings.push(() => socket.write("+OK\r\n"));
            events.emit("ping");
          } else if (/^\d+\r\n\$4\r\nQUIT/i.test(command)) {
            socket.end("+OK\r\n");
          } else {
            socket.write("+OK\r\n");
          }
        }
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return {
      port: (server.address() as AddressInfo).port,
      events,
      openConnections: () => sockets.size,
      sendMoving(toPort: number) {
        const url = `127.0.0.1:${toPort}`;
        for (const socket of sockets) {
          socket.write(`>4\r\n$6\r\nMOVING\r\n:1\r\n:15\r\n$${url.length}\r\n${url}\r\n`);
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

  // Starts a MOVING handoff and runs `interrupt` while the new socket is
  // still connecting, then lets the handoff finish and runs `afterRelease`.
  async function interruptHandoff(
    interrupt: (client: Client, source: FakeNode) => Promise<void>,
    afterRelease: () => Promise<void> = async () => {},
    reconnectStrategy: false | undefined = false,
  ) {
    const source = await startFakeNode();
    const target = await startFakeNode({ holdHandshake: true });
    const client = createClient({
      RESP: 3,
      maintNotifications: "enabled",
      socket: { host: "127.0.0.1", port: source.port, reconnectStrategy },
    });
    client.on("error", () => {});

    try {
      await client.connect();
      const handshake = once(target.events, "handshake");
      source.sendMoving(target.port);
      await handshake;

      await interrupt(client, source);
      target.releaseHandshake();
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

  it("finishes commands queued before close() on the target when the source goes away during the handoff", async () => {
    let ping: Promise<unknown> | undefined;
    let closed: Promise<void> | undefined;
    const { isOpen, targetConnections } = await interruptHandoff(async (client, source) => {
      ping = client.ping();
      closed = client.close();
      source.dropConnections();
    }, async () => {
      // the close carries over to the new socket, so the queued work completes there
      assert.equal(await raceSettled(ping!, 1000), "OK");
      await raceSettled(closed!, 1000);
    });
    assert.equal(isOpen, false);
    assert.equal(targetConnections, 0);
  });

  it("settles every close() still draining when the handoff swaps the socket", async () => {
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
      // before the fix only the newest close() was carried across the swap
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
        // let the new connection finish its handshake, then kill it while the
        // handoff still waits on the held PING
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
  for (const drain of [undefined, "close", "QUIT"] as const) {
    it(`keeps the old connection when the new one is still reconnecting at the swap${drain ? `, and finishes ${drain}` : ""}`, async () => {
      // the source holds a PING so the handoff waits on an in-flight reply
      const source = await startFakeNode({ holdPings: true });
      // the target holds every handshake, so after a drop its reconnect stays
      // open but never becomes ready
      const target = await startFakeNode({ holdHandshake: true });
      const client = createClient({
        RESP: 3,
        maintNotifications: "enabled",
        socket: { host: "127.0.0.1", port: source.port, reconnectStrategy: 0 },
      });
      client.on("error", () => {});

      try {
        await client.connect();
        const pingHeld = once(source.events, "ping");
        const ping = client.ping();
        await pingHeld;

        const firstHandshake = once(target.events, "handshake");
        source.sendMoving(target.port);
        await firstHandshake;
        target.releaseHandshake();
        await sleep(50);
        // drop the new connection once it is up; it reconnects at once and its
        // second handshake is held, so it is open but not ready
        const reconnectHandshake = once(target.events, "handshake");
        target.dropConnections();
        await reconnectHandshake;

        const queued = client.ping();
        const drained = drain === undefined ? Promise.resolve() : drain === "close" ? client.close() : client.quit();
        source.releasePings();

        assert.equal(await raceSettled(ping, 1000), "OK");
        assert.equal(await raceSettled(queued, 1000), "OK");
        await raceSettled(drained, 1000);
        if (drain === undefined) {
          // still usable on the old connection
          assert.equal(client.isOpen, true);
          assert.equal(await raceSettled(client.ping(), 1000), "OK");
        } else {
          assert.equal(client.isOpen, false);
        }
      } finally {
        if (client.isOpen) client.destroy();
        await source.close();
        await target.close();
      }
    });
  }
});
