import { strict as assert } from 'node:assert';
import { EventEmitter, once } from 'node:events';
import * as net from 'node:net';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { RedisClusterClientOptions } from './index';
import RedisClusterSlots, { groupCommandsByDestination, splitInFlightChainTail } from './cluster-slots';
import type { MasterNode, Shard, ShardNode } from './cluster-slots';
import type { CommandToWrite } from '../client/commands-queue';
import { PUBSUB_TYPE } from '../client/pub-sub';
import RedisCommandsQueue from '../client/commands-queue';
import { ClientClosedError, DisconnectsClientError, SocketClosedUnexpectedlyError, TimeoutError } from '../errors';
import { SMIGRATED_EVENT, type SMigratedEvent } from '../client/enterprise-maintenance-manager';

describe('RedisClusterSlots', () => {
  function createCommand(slotNumber?: number) {
    return {
      args: ['CMD'],
      slotNumber
    } as CommandToWrite;
  }

  function createMaster(address: string) {
    return {
      address
    } as MasterNode<
      Record<string, never>,
      Record<string, never>,
      Record<string, never>,
      3,
      Record<string, never>
    >;
  }

  describe('initialization', () => {
    describe('clientSideCache validation', () => {
      const mockEmit: EventEmitter['emit'] = () => true;
      const clientSideCacheConfig = { ttl: 0, maxEntries: 0 };
      const rootNodes: Array<RedisClusterClientOptions> = [
        { socket: { host: 'localhost', port: 30001 } }
      ];

      it('should throw error when clientSideCache is enabled with RESP 2', () => {
        assert.throws(
          () => new RedisClusterSlots({
            rootNodes,
            clientSideCache: clientSideCacheConfig,
            RESP: 2 as const,
          }, mockEmit),
          new Error('Client Side Caching is only supported with RESP3')
        );
      });

      it('should not throw when clientSideCache is enabled with RESP undefined', () => {
        assert.doesNotThrow(() =>
          new RedisClusterSlots({
            rootNodes,
            clientSideCache: clientSideCacheConfig,
          }, mockEmit)
        );
      });

      it('should not throw when clientSideCache is enabled with RESP 3', () => {
        assert.doesNotThrow(() =>
          new RedisClusterSlots({
            rootNodes,
            clientSideCache: clientSideCacheConfig,
            RESP: 3 as const,
          }, mockEmit)
        );
      });
    });
  });

  describe('getRandomNode', ()=> {
    // getRandomNode backs the keyless/fan-out routes, so on a cluster that is
    // not open it must throw the standard ClientClosedError like every other
    // command path rather than returning undefined or spinning the node
    // iterator. The zero-node iterator guard still protects the ready case.
    it('throws ClientClosedError when the cluster is not connected', () => {
        const slots = new RedisClusterSlots({
          rootNodes: []
        }, () => true)
        assert.throws(() => slots.getRandomNode(), ClientClosedError)
      });
  });

  describe('waiting for a connecting node', () => {
    type TestNode = ShardNode<
      Record<string, never>,
      Record<string, never>,
      Record<string, never>,
      3,
      Record<string, never>
    >;

    // a node whose connect never settles, so the only thing that can settle
    // nodeClient() is the connect-wait timeout itself
    function neverConnecting(address: string) {
      return {
        address,
        connectPromise: new Promise(() => {})
      } as unknown as TestNode;
    }

    function raceSettled(promise: Promise<unknown>, ms: number) {
      return Promise.race([
        promise.then(() => 'settled', () => 'settled'),
        new Promise(resolve => setTimeout(() => resolve('pending'), ms))
      ]);
    }

    // `commandOptions.timeout: 0` disables the command timeout
    // (docs/command-options.md) and the command queue already skips its timer
    // for it, so the wait for a connecting node must stay unbounded too —
    // otherwise `setTimeout(..., 0)` rejects every command to a node that is
    // still connecting, the moment it is issued.
    it('treats a zero command timeout as disabled, like undefined', async () => {
      const slots = new RedisClusterSlots({
        rootNodes: [],
        commandOptions: { timeout: 0 }
      }, () => true);

      assert.equal(
        await raceSettled(slots.nodeClient(neverConnecting('127.0.0.1:1')), 50),
        'pending',
        'a zero timeout must leave the connect wait unbounded'
      );
    });

    it('still bounds the wait when a command timeout is set', async () => {
      const slots = new RedisClusterSlots({
        rootNodes: [],
        commandOptions: { timeout: 20 }
      }, () => true);

      await assert.rejects(
        slots.nodeClient(neverConnecting('127.0.0.1:2')),
        TimeoutError
      );
    });

    // `setTimeout` silently collapses a delay past 2**31-1 into 1ms, so a
    // cluster configured with a very long command timeout would have had every
    // command to a connecting node reject almost at once — the opposite of
    // what the timeout asks for. The command queue's deadlines already arm in
    // steps for these, and this wait has to match.
    it('does not reject at once for a timeout past the timer limit', async () => {
      const slots = new RedisClusterSlots({
        rootNodes: [],
        commandOptions: { timeout: 2 ** 31 }
      }, () => true);

      // settle the connect at the end rather than leaving it pending: the
      // waiter's timer is armed for the ~25 day deadline, and resolving is
      // what clears it
      let connected!: (client: unknown) => void;
      const connectPromise = new Promise(resolve => { connected = resolve; });
      const node = {
        address: '127.0.0.1:5',
        connectPromise
      } as unknown as TestNode;

      const waiting = slots.nodeClient(node);

      assert.equal(
        await raceSettled(waiting, 50),
        'pending',
        'a timeout past the timer limit must not reject at once'
      );

      const client = { tag: 'late' };
      connected(client);
      assert.equal(await waiting, client);
    });

    // Every command that waits on an unreachable node used to attach its own
    // handler to the shared connect promise, and because `client.connect()`
    // only settles once the reconnect strategy gives up, those handlers were
    // retained for the whole outage — a caller retrying after each timeout
    // added one more every attempt.
    it('attaches one settlement handler per connect, however many commands wait', async () => {
      const slots = new RedisClusterSlots({
        rootNodes: [],
        commandOptions: { timeout: 500 }
      }, () => true);

      let connected!: (client: unknown) => void;
      const settled = new Promise(resolve => { connected = resolve; });
      let attachments = 0;
      const connectPromise = {
        then(onFulfilled: unknown, onRejected: unknown) {
          attachments++;
          return settled.then(onFulfilled as never, onRejected as never);
        }
      };

      const node = {
        address: '127.0.0.1:3',
        connectPromise
      } as unknown as TestNode;

      const waiting = [slots.nodeClient(node), slots.nodeClient(node), slots.nodeClient(node)];
      assert.equal(attachments, 1, 'three waiters must share a single attachment');

      const client = { tag: 'connected' };
      connected(client);
      assert.deepEqual(await Promise.all(waiting), [client, client, client]);
    });

    it('drops a waiter that timed out and still serves later ones', async () => {
      const slots = new RedisClusterSlots({
        rootNodes: [],
        commandOptions: { timeout: 20 }
      }, () => true);

      let connected!: (client: unknown) => void;
      const connectPromise = new Promise(resolve => { connected = resolve; });
      const node = {
        address: '127.0.0.1:4',
        connectPromise
      } as unknown as TestNode;

      await assert.rejects(slots.nodeClient(node), TimeoutError);

      const client = { tag: 'late' };
      const later = slots.nodeClient(node);
      connected(client);
      assert.equal(await later, client);
    });
  });

  describe('groupCommandsByDestination', () => {
    it('groups commands by their slot owner instead of the fallback destination', () => {
      const fallback = createMaster('fallback:6379');
      const slotOwner = createMaster('slot-owner:6379');
      const otherSlotOwner = createMaster('other-slot-owner:6379');
      const slots = [] as Array<Shard<
        Record<string, never>,
        Record<string, never>,
        Record<string, never>,
        3,
        Record<string, never>
      >>;
      slots[1] = { master: slotOwner };
      slots[2] = { master: otherSlotOwner };

      const slotless = createCommand();
      const slotOne = createCommand(1);
      const slotTwo = createCommand(2);

      const { byDestination, unrouted } = groupCommandsByDestination(
        [slotless, slotOne, slotTwo],
        slots,
        fallback
      );

      assert.deepEqual(byDestination.get(fallback), [slotless]);
      assert.deepEqual(byDestination.get(slotOwner), [slotOne]);
      assert.deepEqual(byDestination.get(otherSlotOwner), [slotTwo]);
      assert.deepEqual(unrouted, []);
    });

    it('falls back when a command has no known slot owner', () => {
      const fallback = createMaster('fallback:6379');
      const command = createCommand(10);

      const { byDestination, unrouted } = groupCommandsByDestination([command], [], fallback);

      assert.deepEqual(byDestination.get(fallback), [command]);
      assert.deepEqual(unrouted, []);
    });

    it('reports commands as unrouted instead of dropping them when there is no fallback either', () => {
      const slotless = createCommand();
      const unknownSlot = createCommand(10);

      const { byDestination, unrouted } = groupCommandsByDestination(
        [slotless, unknownSlot],
        [],
        undefined
      );

      assert.strictEqual(byDestination.size, 0);
      assert.deepEqual(unrouted, [slotless, unknownSlot]);
    });
  });

  describe('splitInFlightChainTail', () => {
    function createChainCommand(chainId: symbol, slotNumber?: number) {
      return { args: ['CMD'], slotNumber, chainId } as CommandToWrite;
    }

    // Mirrors the full-node-loss path in cluster-slots.ts: extractAllCommands()
    // pulls everything out of a dying node's queue regardless of slot, then
    // this function has to tell apart the in-flight chain's own queued tail
    // (whose head is already sent, out of view in #waitingForReply - can't be
    // safely relocated) from an unrelated, fully-queued chain that happens to
    // be sitting right behind it and is safe to relocate whole.
    it('separates only the in-flight chain\'s tail and leaves an unrelated, fully-queued chain relocatable', () => {
      const chainA = Symbol('Chain A (in-flight)');
      const chainB = Symbol('Chain B (fully queued, never sent)');

      const chainATail = [createChainCommand(chainA, 5), createChainCommand(chainA, 5)];
      const chainBCommands = [
        createChainCommand(chainB, 1),
        createChainCommand(chainB, 1),
        createChainCommand(chainB, 1),
      ];

      const { inFlightChainTail, relocatable } = splitInFlightChainTail(
        [...chainATail, ...chainBCommands],
        chainA,
      );

      // The in-flight chain's tail is set apart, not relocatable - the
      // caller rejects it...
      assert.deepEqual(inFlightChainTail, chainATail);
      // ...and chain B, despite queuing right behind it, isn't mistaken for
      // part of it - it comes back whole, ready to relocate atomically.
      assert.deepEqual(relocatable, chainBCommands);
    });

    it('treats every command as relocatable when nothing is in flight', () => {
      const chainB = Symbol('Chain B');
      const commands = [createChainCommand(chainB, 1), createChainCommand(chainB, 1)];

      const { inFlightChainTail, relocatable } = splitInFlightChainTail(commands, undefined);

      assert.deepEqual(inFlightChainTail, []);
      assert.deepEqual(relocatable, commands);
    });
  });

  describe('nodeClient after a terminal connect failure (#3396)', () => {
    // Point a node at a dead address with reconnectStrategy disabled so the
    // very first connect fails terminally (no retries).
    function createSlots() {
      return new RedisClusterSlots({
        rootNodes: [{ socket: { host: '127.0.0.1', port: 1 } }],
        defaults: { socket: { host: '127.0.0.1', port: 1, reconnectStrategy: false, connectTimeout: 100 } },
      }, () => true, 'test-cluster');
    }

    function createNode() {
      return {
        address: '127.0.0.1:1',
        host: '127.0.0.1',
        port: 1,
        id: 'test-node',
        readonly: false,
      } as ShardNode<Record<string, never>, Record<string, never>, Record<string, never>, 3, Record<string, never>>;
    }

    it('does not cache the dead client and retries on the next call', async () => {
      const slots = createSlots();
      const node = createNode();

      // First attempt fails terminally, and must reject with the real connect
      // error — not a ClientClosedError thrown by destroy() on the dead client
      // (which would prove destroy() is not idempotent on a closed socket).
      await assert.rejects(slots.nodeClient(node), (err: unknown) => {
        assert(!(err instanceof ClientClosedError), 'should surface the real connect error, not ClientClosedError from destroy()');
        return true;
      });
      // The dead client must not stay cached...
      assert.equal(node.client, undefined, 'dead client should be cleared, not cached');

      // ...so the second call retries with a fresh client and fails again.
      // Before the fix it resolved to the cached dead client (no rejection).
      await assert.rejects(slots.nodeClient(node), 'second call must retry, not return the cached dead client');
      assert.equal(node.client, undefined);
    });
  });

  describe('nodeClient after a connected node gives up', () => {
    // A minimal RESP2 server: +OK to every command and a one-shard CLUSTER
    // SLOTS reply pointing at itself, so the cluster connects for real.
    // With `holdPings` set, PING replies wait until releasePings().
    async function startFakeNode({ holdPings = false } = {}) {
      const sockets = new Set<Socket>();
      const heldPings: Array<() => void> = [];
      const pingHeld = new EventEmitter();
      const server = createServer(socket => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('data', chunk => {
          for (const command of chunk.toString().split('*').filter(part => /^\d+\r\n\$/.test(part))) {
            if (holdPings && /^1\r\n\$4\r\nPING/i.test(command)) {
              heldPings.push(() => socket.write('+PONG\r\n'));
              pingHeld.emit('held');
            } else if (/CLUSTER\r\n\$5\r\nSLOTS/i.test(command)) {
              const { port } = server.address() as AddressInfo;
              socket.write(`*1\r\n*3\r\n:0\r\n:16383\r\n*3\r\n$9\r\n127.0.0.1\r\n:${port}\r\n$2\r\nid\r\n`);
            } else {
              socket.write('+OK\r\n');
            }
          }
        });
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      return {
        port: (server.address() as AddressInfo).port,
        pingHeld,
        releasePings() {
          for (const reply of heldPings.splice(0)) reply();
        },
        dropConnections() {
          for (const socket of sockets) socket.destroy();
        },
        openConnections() {
          return sockets.size;
        },
        async close() {
          for (const socket of sockets) socket.destroy();
          server.close();
          await once(server, 'close');
        }
      };
    }

    it('replaces a node client whose reconnectStrategy gave up after it connected', async () => {
      const server = await startFakeNode();
      // reconnectStrategy: false makes the dropped connection terminal, as a
      // socket timeout is with the default strategy
      const slots = new RedisClusterSlots({
        rootNodes: [{ socket: { host: '127.0.0.1', port: server.port } }],
        defaults: { socket: { reconnectStrategy: false } },
        RESP: 2
      }, () => true, 'test-cluster');

      try {
        await slots.connect();
        const node = slots.masters[0];
        const first = await slots.nodeClient(node);
        assert.ok(first.isOpen);

        const terminated = once(first, 'terminated');
        server.dropConnections();
        await terminated;
        assert.equal(first.isOpen, false);

        // Before the fix this resolved to the same closed client, so every
        // command for the node's slots failed with ClientClosedError.
        const second = await slots.nodeClient(node);
        assert.notEqual(second, first, 'the closed client must be replaced');
        assert.ok(second.isOpen, 'the replacement must be connected');
        assert.equal(node.client, second);
      } finally {
        slots.destroy();
        await server.close();
      }
    });

    it('keeps a node client that is still draining after close()', async () => {
      const server = await startFakeNode({ holdPings: true });
      const slots = new RedisClusterSlots({
        rootNodes: [{ socket: { host: '127.0.0.1', port: server.port } }],
        RESP: 2
      }, () => true, 'test-cluster');

      try {
        await slots.connect();
        const node = slots.masters[0];
        const first = await slots.nodeClient(node);

        const held = once(server.pingHeld, 'held');
        const ping = first.ping();
        await held;
        first.close();
        assert.equal(first.isOpen, false);
        assert.ok(first.isReady, 'the client is still draining');

        // close() never emits 'terminated', so the draining client stays
        // registered and its pending PING still resolves.
        assert.equal(await slots.nodeClient(node), first, 'a draining client must not be replaced');

        server.releasePings();
        assert.equal(await ping, 'PONG');
      } finally {
        slots.destroy();
        await server.close();
      }
    });

    it('does not reconnect a closed node client after the cluster is destroyed', async () => {
      const server = await startFakeNode();
      const slots = new RedisClusterSlots({
        rootNodes: [{ socket: { host: '127.0.0.1', port: server.port } }],
        defaults: { socket: { reconnectStrategy: false } },
        RESP: 2
      }, () => true, 'test-cluster');

      try {
        await slots.connect();
        const node = slots.masters[0];
        const first = await slots.nodeClient(node);
        slots.destroy();

        assert.equal(await slots.nodeClient(node), first, 'a destroyed cluster must not open new connections');
        assert.equal(first.isOpen, false);
      } finally {
        slots.destroy();
        await server.close();
      }
    });

    it('drops a node client that gives up during its first connect, once, and retries on the next call', async () => {
      // The cluster itself connects to a live node; this node's port refuses
      // connections and reconnectStrategy is disabled, so its first connect()
      // gives up. That runs both the 'terminated' listener and the catch in
      // #createNodeClient.
      const server = await startFakeNode();
      const deadServer = createServer();
      deadServer.listen(0, '127.0.0.1');
      await once(deadServer, 'listening');
      const deadPort = (deadServer.address() as AddressInfo).port;
      deadServer.close();
      await once(deadServer, 'close');

      const slots = new RedisClusterSlots({
        rootNodes: [{ socket: { host: '127.0.0.1', port: server.port } }],
        defaults: { socket: { reconnectStrategy: false } },
        RESP: 2
      }, () => true, 'test-cluster');

      try {
        await slots.connect();
        const node = {
          address: `127.0.0.1:${deadPort}`,
          host: '127.0.0.1',
          port: deadPort,
          id: 'dead-node',
          readonly: false,
        } as ShardNode<Record<string, never>, Record<string, never>, Record<string, never>, 2, Record<string, never>>;

        const connect = slots.nodeClient(node);
        const first = node.client!;
        let terminatedCount = 0;
        first.on('terminated', () => terminatedCount++);

        // the real connect error surfaces, not ClientClosedError from a second destroy()
        await assert.rejects(connect, (err: unknown) => {
          assert(!(err instanceof ClientClosedError), 'should surface the real connect error');
          return true;
        });
        assert.equal(terminatedCount, 1);
        assert.equal(node.client, undefined, 'the dead client must not stay cached');
        assert.equal(first.isOpen, false);

        // the next call connects a fresh client (and fails again, as the port is still closed)
        const retry = slots.nodeClient(node);
        assert.notEqual(node.client, first, 'the next call must create a fresh client');
        await assert.rejects(retry);
        assert.equal(node.client, undefined);
      } finally {
        slots.destroy();
        await server.close();
      }
    });

    it('rejects pending commands with the socket failure when the node gives up', async () => {
      const server = await startFakeNode({ holdPings: true });
      const slots = new RedisClusterSlots({
        rootNodes: [{ socket: { host: '127.0.0.1', port: server.port } }],
        defaults: { socket: { reconnectStrategy: false } },
        RESP: 2
      }, () => true, 'test-cluster');

      try {
        await slots.connect();
        const client = await slots.nodeClient(slots.masters[0]);
        client.on('error', () => {});

        const held = once(server.pingHeld, 'held');
        const ping = client.ping();
        await held;
        server.dropConnections();

        // destroying the client synchronously on 'terminated' rejected it with
        // DisconnectsClientError, hiding the cause
        await assert.rejects(ping, SocketClosedUnexpectedlyError);
      } finally {
        slots.destroy();
        await server.close();
      }
    });

    it('does not open a node connection after the cluster is destroyed, once the node gave up', async () => {
      const server = await startFakeNode();
      const slots = new RedisClusterSlots({
        rootNodes: [{ socket: { host: '127.0.0.1', port: server.port } }],
        defaults: { socket: { reconnectStrategy: false } },
        RESP: 2
      }, () => true, 'test-cluster');

      try {
        await slots.connect();
        const node = slots.masters[0];
        const first = await slots.nodeClient(node);
        const terminated = once(first, 'terminated');
        server.dropConnections();
        await terminated;
        assert.equal(node.client, undefined);

        // a caller still holding the node after teardown
        slots.destroy();
        await assert.rejects(slots.nodeClient(node), ClientClosedError);
        assert.equal(node.client, undefined, 'no replacement must be created');
      } finally {
        slots.destroy();
        await server.close();
      }
    });

    // Drives a full-slot migration away from a real source node client, whose
    // connection drops while the migration awaits its in-flight replies.
    // reconnectStrategy: false makes the drop terminal, so the client emits a
    // real 'terminated' and the listener clears node.client. `whileTerminated`
    // runs at that point, before the migration resumes; `beforeMigration` runs
    // just before the SMIGRATED handler.
    type TestSlots = RedisClusterSlots<Record<string, never>, Record<string, never>, Record<string, never>, 2, Record<string, never>>;
    type TestNode = MasterNode<Record<string, never>, Record<string, never>, Record<string, never>, 2, Record<string, never>>;
    async function migrateAwayFromTerminatingSource({
      whileTerminated = async () => {},
      beforeMigration = () => {},
    }: {
      whileTerminated?: (slots: TestSlots, sourceNode: TestNode) => Promise<void>;
      beforeMigration?: (slots: TestSlots, sourceNode: TestNode) => void;
    } = {}) {
      const server = await startFakeNode();
      const errors: unknown[] = [];
      const slots = new RedisClusterSlots<Record<string, never>, Record<string, never>, Record<string, never>, 2, Record<string, never>>({
        rootNodes: [{ socket: { host: '127.0.0.1', port: server.port } }],
        defaults: { socket: { reconnectStrategy: false } },
        RESP: 2
      }, (event: string, err: unknown) => {
        if (event === 'error') errors.push(err);
        return true;
      }, 'test-cluster');

      try {
        await slots.connect();
        const sourceNode = slots.masters[0];
        const sourceClient = await slots.nodeClient(sourceNode);
        const [handler] = (sourceClient as unknown as EventEmitter).listeners(SMIGRATED_EVENT) as [(e: SMigratedEvent) => Promise<void>];

        const queue = sourceClient._getQueue();
        queue.waitForInflightCommandsToComplete = async () => {
          const terminated = once(sourceClient, 'terminated');
          server.dropConnections();
          await terminated;
          assert.equal(sourceNode.client, undefined, "the 'terminated' listener clears node.client");
          await whileTerminated(slots, sourceNode);
          return false;
        };

        const destNode = {
          address: 'dest:6379', host: 'dest', port: 6379,
          client: { _clientId: 'dest-client', _pause: () => {}, _unpause: () => {}, destroy: () => {} },
        } as unknown as MasterNode<Record<string, never>, Record<string, never>, Record<string, never>, 2, Record<string, never>>;
        slots.nodeByAddress.set('dest:6379', destNode);
        slots.masters.push(destNode);
        slots.slots.fill({ master: sourceNode });
        slots.slots[16383] = { master: destNode };
        beforeMigration(slots, sourceNode);

        await handler({
          seqId: 1,
          entries: [{
            source: { host: '127.0.0.1', port: server.port },
            destinations: [{ addr: { host: 'dest', port: 6379 }, slots: [[0, 16382]] }],
          }],
        } as SMigratedEvent);

        return { errors, slots, sourceNode, sourceClient, server };
      } catch (err) {
        slots.destroy();
        await server.close();
        throw err;
      }
    }

    it('finishes a slot migration whose source client terminates mid-migration', async () => {
      const { errors, slots, sourceNode, sourceClient, server } = await migrateAwayFromTerminatingSource();
      try {
        // reading sourceNode.client after the await threw a TypeError, so the
        // emptied source stayed in masters and nodeByAddress
        assert.deepEqual(errors, []);
        assert.equal(slots.nodeByAddress.has(sourceNode.address), false);
        assert.equal(slots.masters.includes(sourceNode), false);
        assert.equal(sourceClient.isOpen, false);
      } finally {
        slots.destroy();
        await server.close();
      }
    });

    it('closes a node client opened for the source while it was migrating away', async () => {
      let replacement: Awaited<ReturnType<RedisClusterSlots['nodeClient']>> | undefined;
      const { errors, slots, sourceNode, server } = await migrateAwayFromTerminatingSource({
        whileTerminated: async (slots, sourceNode) => {
          // a command routed to the source while the migration waits
          replacement = await slots.nodeClient(sourceNode);
          assert.ok(replacement.isOpen);
        },
      });
      try {
        assert.deepEqual(errors, []);
        assert.ok(replacement);
        // before the fix it stayed open and untracked, even after destroy()
        assert.equal(replacement.isOpen, false, 'the replacement must be closed with the removed node');
        assert.equal(sourceNode.client, undefined);
        // the server sees the close a moment later
        for (let i = 0; server.openConnections() > 0 && i < 50; i++) {
          await sleep(10);
        }
        assert.equal(server.openConnections(), 0);
      } finally {
        slots.destroy();
        await server.close();
      }
    });

    it('closes that node client when the migration fails after removing the source', async () => {
      let replacement: Awaited<ReturnType<RedisClusterSlots['nodeClient']>> | undefined;
      const { errors, slots, sourceNode, server } = await migrateAwayFromTerminatingSource({
        whileTerminated: async (slots, sourceNode) => {
          replacement = await slots.nodeClient(sourceNode);
        },
        // the source also serves pub/sub, and moving its listeners throws
        // after the node has been removed from the topology
        beforeMigration: (slots, sourceNode) => {
          slots.pubSubNode = {
            address: sourceNode.address,
            client: {
              _clientId: 'pubsub-client',
              _pause: () => {},
              _unpause: () => {},
              _getQueue: () => ({ waitForInflightCommandsToComplete: async () => false }),
              getPubSubListeners: () => { throw new Error('pub/sub move failed'); },
            },
          } as unknown as typeof slots.pubSubNode;
        },
      });
      try {
        assert.equal(errors.length, 1);
        assert.equal(slots.nodeByAddress.has(sourceNode.address), false);
        assert.ok(replacement);
        // before the fix only the success path closed it
        assert.equal(replacement.isOpen, false, 'the replacement must be closed on the error path too');
      } finally {
        slots.pubSubNode = undefined;
        slots.destroy();
        await server.close();
      }
    });

    it('does not open a node client for a source a migration removed', async () => {
      const { slots, sourceNode, server } = await migrateAwayFromTerminatingSource();
      try {
        // a caller still holding the removed node, e.g. an in-flight scan
        await assert.rejects(slots.nodeClient(sourceNode), ClientClosedError);
        assert.equal(sourceNode.client, undefined);
        for (let i = 0; server.openConnections() > 0 && i < 50; i++) {
          await sleep(10);
        }
        assert.equal(server.openConnections(), 0);
      } finally {
        slots.destroy();
        await server.close();
      }
    });

    it('does not open a node client for a node from before the cluster was reconnected', async () => {
      const server = await startFakeNode();
      const slots = new RedisClusterSlots({
        rootNodes: [{ socket: { host: '127.0.0.1', port: server.port } }],
        defaults: { socket: { reconnectStrategy: false } },
        RESP: 2
      }, () => true, 'test-cluster');

      try {
        await slots.connect();
        const oldNode = slots.masters[0];
        const first = await slots.nodeClient(oldNode);
        const terminated = once(first, 'terminated');
        server.dropConnections();
        await terminated;
        assert.equal(oldNode.client, undefined);

        slots.destroy();
        await slots.connect();
        assert.notEqual(slots.masters[0], oldNode);

        // a caller still holding the node from the first session
        await assert.rejects(slots.nodeClient(oldNode), ClientClosedError);

        slots.destroy();
        for (let i = 0; server.openConnections() > 0 && i < 50; i++) {
          await sleep(10);
        }
        // before the fix that node's new connection outlived destroy()
        assert.equal(server.openConnections(), 0);
      } finally {
        slots.destroy();
        await server.close();
      }
    });
  });

  describe('getClientAndSlotNumber with an empty-string key', () => {
    // A minimal RESP2 node that owns every slot, so slots[0].master is itself.
    async function startFakeNode() {
      const sockets = new Set<Socket>();
      const server = createServer(socket => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('data', chunk => {
          for (const command of chunk.toString().split('*').filter(part => /^\d+\r\n\$/.test(part))) {
            if (/CLUSTER\r\n\$5\r\nSLOTS/i.test(command)) {
              const { port } = server.address() as AddressInfo;
              socket.write(`*1\r\n*3\r\n:0\r\n:16383\r\n*3\r\n$9\r\n127.0.0.1\r\n:${port}\r\n$2\r\nid\r\n`);
            } else {
              socket.write('+OK\r\n');
            }
          }
        });
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      return {
        port: (server.address() as AddressInfo).port,
        async close() {
          for (const socket of sockets) socket.destroy();
          server.close();
          await once(server, 'close');
        }
      };
    }

    // `""` is a valid Redis key (slot 0). `!firstKey` wrongly classified it as
    // keyless and routed it to a random node, dropping the slot; a `MOVED` storm
    // (or MaxCommandRedirectionsError on a large cluster) followed. It must route
    // by slot like any other key.
    it('routes the empty-string key by its slot, not as keyless', async () => {
      const server = await startFakeNode();
      const slots = new RedisClusterSlots({
        rootNodes: [{ socket: { host: '127.0.0.1', port: server.port } }],
        RESP: 2
      }, () => true, 'test-cluster');

      try {
        await slots.connect();

        // The keyed path sets slotNumber; the keyless random-node branch leaves
        // it undefined, so slotNumber is the signal that `""` routed correctly.
        const empty = await slots.getClientAndSlotNumber('', false);
        assert.equal(empty.slotNumber, 0, 'empty-string key must resolve its slot');
        assert.equal(empty.client, slots.slots[0].master.client);

        // A genuinely keyless command still goes to a random node with no slot.
        const keyless = await slots.getClientAndSlotNumber(undefined, false);
        assert.equal(keyless.slotNumber, undefined);
      } finally {
        slots.destroy();
        await server.close();
      }
    });
  });

  describe('destroy() during discovery', () => {
    // A minimal RESP2 server: +OK to every command and a one-shard CLUSTER
    // SLOTS reply pointing at itself. With `hold` set the slots reply waits
    // for release(), so it can land after destroy(); with `rejecting` set new
    // connections are dropped at once.
    async function startFakeNode() {
      const sockets = new Set<Socket>();
      let releaseSlots!: () => void;
      const state = { hold: false, rejecting: false };
      const server = createServer(socket => {
        if (state.rejecting) {
          socket.destroy();
          return;
        }
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('data', chunk => {
          // one reply per command; commands are RESP arrays starting with '*'
          for (const command of chunk.toString().split('*').filter(part => /^\d+\r\n\$/.test(part))) {
            if (/CLUSTER\r\n\$5\r\nSLOTS/i.test(command)) {
              const { port } = server.address() as AddressInfo;
              const reply = () => socket.write(`*1\r\n*3\r\n:0\r\n:16383\r\n*3\r\n$9\r\n127.0.0.1\r\n:${port}\r\n$2\r\nid\r\n`);
              if (state.hold) {
                releaseSlots = reply;
                server.emit('slots-requested');
              } else {
                reply();
              }
            } else {
              socket.write('+OK\r\n');
            }
          }
        });
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      return {
        port: (server.address() as AddressInfo).port,
        state,
        nextSlotsRequest: () => once(server, 'slots-requested'),
        release: () => releaseSlots(),
        dropConnections() {
          for (const socket of sockets) socket.destroy();
        },
        async close() {
          for (const socket of sockets) socket.destroy();
          server.close();
          await once(server, 'close');
        }
      };
    }

    it('a slots reply landing after destroy() creates no node clients and emits no error', async () => {
      const server = await startFakeNode();
      server.state.hold = true;
      const emitted: Array<string> = [];
      const slots = new RedisClusterSlots({
        rootNodes: [{ socket: { host: '127.0.0.1', port: server.port } }],
        RESP: 2
      }, ((event: string) => {
        emitted.push(event);
        return true;
      }) as never, 'test-cluster');

      try {
        const slotsRequested = server.nextSlotsRequest();
        const connecting = slots.connect();
        await slotsRequested;
        slots.destroy();
        server.release();

        await assert.rejects(connecting, /Cluster closed/);
        assert.equal(slots.nodeByAddress.size, 0, 'no node client may be created after destroy()');
        assert.deepEqual(emitted.filter(event => event === 'error'), []);
      } finally {
        slots.destroy();
        await server.close();
      }
    });

    it('a background topology refresh cut short by destroy() emits no error', async () => {
      const server = await startFakeNode();
      const emitted: Array<string> = [];
      let reconnects = 0;
      const slots = new RedisClusterSlots({
        rootNodes: [{ socket: { host: '127.0.0.1', port: server.port } }],
        RESP: 2,
        topologyRefreshOnReconnectionAttemptStrategy: 1
      }, ((event: string) => {
        emitted.push(event);
        // the second reconnect attempt schedules the refresh: let its
        // discovery client in, and hold its slots reply
        if (event === 'node-reconnecting' && ++reconnects === 2) {
          server.state.rejecting = false;
          server.state.hold = true;
        }
        return true;
      }) as never, 'test-cluster');

      try {
        await slots.connect();
        const slotsRequested = server.nextSlotsRequest();
        server.state.rejecting = true;
        server.dropConnections();
        await slotsRequested;
        slots.destroy();
        server.release();
        await new Promise(resolve => setTimeout(resolve, 50));

        assert.deepEqual(emitted.filter(event => event === 'error'), []);
      } finally {
        slots.destroy();
        await server.close();
      }
    });
  });

  describe('#handleSmigrated error recovery', () => {
    // #handleSmigrated is a private class-field arrow function. RedisClusterSlots
    // registers it as a SMIGRATED_EVENT listener on every client it creates via
    // #createClient. #createNodeClient sets node.client synchronously before
    // connect() is awaited, giving us a one-tick window to retrieve the bound
    // function via EventEmitter.listeners() before the terminal connect failure
    // clears it. This avoids any native-private-field access.
    function createSlots() {
      return new RedisClusterSlots({
        rootNodes: [{ socket: { host: '127.0.0.1', port: 1 } }],
        defaults: { socket: { host: '127.0.0.1', port: 1, reconnectStrategy: false, connectTimeout: 100 } },
      }, () => true, 'test-cluster');
    }

    function createNode() {
      return {
        address: '127.0.0.1:1',
        host: '127.0.0.1',
        port: 1,
        id: 'handler-probe',
        readonly: false,
      } as ShardNode<Record<string, never>, Record<string, never>, Record<string, never>, 3, Record<string, never>>;
    }

    it('unpauses destination nodes when an error is thrown after pausing them', async () => {
      const slots = createSlots();

      // nodeClient() calls #createNodeClient which sets node.client synchronously
      // before returning the connect Promise — grab the SMIGRATED listener before
      // the terminal connect failure clears node.client.
      const probe = createNode();
      const connectPromise = slots.nodeClient(probe);
      const [handler] = (probe.client as EventEmitter).listeners(SMIGRATED_EVENT) as [(e: SMigratedEvent) => Promise<void>];
      await assert.rejects(connectPromise as Promise<unknown>);

      // Track pause/unpause calls on a mock destination node.
      let destPauseCount = 0;
      let destUnpauseCount = 0;
      const destNode = {
        address: 'dest:6379',
        host: 'dest',
        port: 6379,
        client: {
          _pause:   () => { destPauseCount++; },
          _unpause: () => { destUnpauseCount++; },
        },
      } as unknown as MasterNode<Record<string, never>, Record<string, never>, Record<string, never>, 3, Record<string, never>>;

      // Source node whose _getQueue().extractCommandsForSlots throws, forcing
      // the catch path after the destination has already been paused (step 4
      // runs after the step-2 pause but before the step-5 unpause).
      const sourceNode = {
        address: 'source:6379',
        client: {
          _pause:   () => {},
          _unpause: () => {},
          _getQueue: () => ({
            extractCommandsForSlots: () => { throw new Error('forced'); },
          }),
        },
      } as unknown as MasterNode<Record<string, never>, Record<string, never>, Record<string, never>, 3, Record<string, never>>;

      slots.nodeByAddress.set('source:6379', sourceNode);
      slots.nodeByAddress.set('dest:6379', destNode);
      // Fill every slot with the destNode shard so that:
      //  (a) existingShard lookup succeeds (takes the existing-destination branch
      //      which pauses destNode before the forced throw), and
      //  (b) the debug-log line that does [...new Set(this.slots)] does not hit
      //      undefined.master on the sparse holes of the initial new Array(16384).
      slots.slots.fill({ master: destNode });

      const event: SMigratedEvent = {
        seqId: 1,
        entries: [{
          source: { host: 'source', port: 6379 },
          destinations: [{ addr: { host: 'dest', port: 6379 }, slots: [0] }],
        }],
      };

      // The handler catches its own errors and re-emits them; it must not throw.
      await handler(event);

      assert.equal(destPauseCount, 1, 'destination should have been paused during migration');
      assert.equal(destUnpauseCount, 1, 'destination must be unpaused even when an error aborts the migration');
    });
  });

  describe('pubSubNode stale pointer and callback guard', () => {
    // Minimal CLUSTER SLOTS response: 1 shard [0-16383], master at 127.0.0.1:1 (dead port)
    const SLOTS_RESPONSE =
      '*1\r\n*3\r\n:0\r\n:16383\r\n*3\r\n$9\r\n127.0.0.1\r\n:1\r\n$5\r\nnode1\r\n';

    let mockServer: net.Server;
    let mockPort: number;

    before(async () => {
      mockServer = net.createServer(socket => {
        socket.once('data', () => socket.write(SLOTS_RESPONSE));
      });

      await new Promise<void>((resolve, reject) => {
        mockServer.on('error', reject);
        mockServer.listen(0, '127.0.0.1', () => {
          mockPort = (mockServer.address() as net.AddressInfo).port;
          resolve();
        });
      });
    });

    after(done => mockServer.close(done));

    function createSlots() {
      return new RedisClusterSlots({
        rootNodes: [{ socket: { host: '127.0.0.1', port: mockPort } }],
        defaults: {
          socket: { reconnectStrategy: false, connectTimeout: 500 },
          disableClientInfo: true,
        },
        minimizeConnections: true,
        RESP: 2 as const,
      }, () => true, 'test-cluster');
    }

    // When #discover() removes the pub-sub node's address from the topology and
    // both listener maps are empty, pubSubNode must be nulled (fix: cluster-slots.ts
    // line ~381). Without the fix, pubSubNode kept pointing at the destroyed client;
    // getPubSubClient() then returned Promise.resolve(destroyedClient), causing
    // ClientClosedError on every subsequent subscribe.
    it('pubSubNode is undefined after topology removes the pub-sub address', async function () {
      this.timeout(5000);

      const slots = createSlots();
      await slots.connect();

      // Plant a pubSubNode at an address NOT in the mock topology so that
      // #discover() destroys and nulls it on the next rediscovery.
      slots.pubSubNode = {
        address: '127.0.0.1:9999',
        client: {
          _clientId: 'stale-pub-sub',
          destroy() {},
          _getQueue: () => ({
            removeAllPubSubListeners: () => ({
              [PUBSUB_TYPE.CHANNELS]: new Map(),
              [PUBSUB_TYPE.PATTERNS]: new Map(),
              [PUBSUB_TYPE.SHARDED]: new Map()
            })
          }),
          getPubSubListeners: () => new Map(),
        },
      } as unknown as NonNullable<typeof slots.pubSubNode>;

      // Trigger topology rediscovery — #discover() sees pubSubNode.address is
      // not in addressesInUse and calls destroy() + sets pubSubNode = undefined.
      await slots.rediscover();

      assert.equal(slots.pubSubNode, undefined,
        'pubSubNode must be cleared when the address leaves the topology with no listeners');

      slots.destroy();
    });

    // When a second topology rediscovery fires while the first pub-sub connection
    // is still connecting, the first connection's .catch callback must not null a
    // newer pubSubNode that was set by the second rediscovery.
    it('catch callback does not clear a newer pubSubNode', async function () {
      this.timeout(5000);

      const slots = createSlots();
      await slots.connect();

      // Triggers #initiatePubSubClient() → picks the single master at 127.0.0.1:1
      // (dead port). The method sets slots.pubSubNode synchronously, then returns
      // a connectPromise that will reject with ECONNREFUSED.
      const connectPromise = slots.getPubSubClient();
      const originalPubSubNode = slots.pubSubNode;
      assert.ok(originalPubSubNode, 'pubSubNode set synchronously by #initiatePubSubClient');

      // Simulate a concurrent topology rediscovery replacing pubSubNode before
      // the in-flight connection fails.
      const mockNewerNode = { address: '127.0.0.1:2', client: { destroy() {} } } as unknown as NonNullable<typeof slots.pubSubNode>;
      slots.pubSubNode = mockNewerNode;

      // Let the original connection attempt reject (ECONNREFUSED to port 1).
      await assert.rejects(connectPromise);

      // The guard in #initiatePubSubClient's .catch:
      //   if (this.pubSubNode === pubSubNode) { this.pubSubNode = undefined; }
      // must NOT have fired because this.pubSubNode was already replaced.
      assert.equal(slots.pubSubNode, mockNewerNode,
        'catch callback must not clear a newer pubSubNode');

      slots.destroy();
    });

    // A multi-db pub/sub move tears down a still-connecting sharded client and
    // can seat a replacement on the same master before that connect rejects.
    it('a torn-down sharded connect does not clear a newer master.pubSub', async function () {
      this.timeout(5000);

      const slots = createSlots();
      await slots.connect();

      const connectPromise = slots.getShardedPubSubClient('channel');
      const master = slots.masters[0];
      assert.ok(master.pubSub, 'master.pubSub set synchronously by #initiateShardedPubSubClient');

      // the move away destroys the connecting client and clears the slot...
      slots.removeAllPubSubListeners();
      assert.equal(master.pubSub, undefined);

      // ...and a move back seats a replacement before the stale connect settles
      const replacement = {
        client: { _clientId: 'replacement', destroy() {} }
      } as unknown as NonNullable<typeof master.pubSub>;
      master.pubSub = replacement;

      await assert.rejects(connectPromise);

      assert.equal(master.pubSub, replacement,
        'a stale connect rejection must not clear the replacement');

      slots.destroy();
    });
  });

  describe('pubSubNode re-pick on unreachable node (#3685)', () => {
    type TestSlots = RedisClusterSlots<
      Record<string, never>,
      Record<string, never>,
      Record<string, never>,
      2,
      Record<string, never>
    >;

    function buildSlotsReply(nodes: Array<{ from: number; to: number; port: number; id: string }>) {
      return `*${nodes.length}\r\n` + nodes.map(n =>
        `*3\r\n:${n.from}\r\n:${n.to}\r\n*3\r\n$9\r\n127.0.0.1\r\n:${n.port}\r\n$${n.id.length}\r\n${n.id}\r\n`
      ).join('');
    }

    function createMockRedisServer(getSlotsReply: () => string, subscribedChannels: string[]) {
      const sockets = new Set<net.Socket>();
      const server = net.createServer(socket => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('data', chunk => {
          const text = chunk.toString('utf8');
          if (/CLUSTER\r\n\$5\r\nSLOTS/i.test(text)) {
            socket.write(getSlotsReply());
            return;
          }
          const subMatch = text.match(/SUBSCRIBE\r\n([\s\S]+)/i);
          if (subMatch) {
            const channelMatches = [...subMatch[1].matchAll(/\$\d+\r\n([^\r\n]+)\r\n/g)];
            channelMatches.forEach((m, idx) => {
              const channel = m[1];
              subscribedChannels.push(channel);
              socket.write(
                `*3\r\n$9\r\nsubscribe\r\n$${Buffer.byteLength(channel)}\r\n${channel}\r\n:${idx + 1}\r\n`
              );
            });
            return;
          }
          if (/PING/i.test(text)) {
            socket.write('+PONG\r\n');
            return;
          }
          socket.write('+OK\r\n');
        });
      });

      return {
        server,
        listen: () => new Promise<number>((resolve, reject) => {
          server.on('error', reject);
          server.listen(0, '127.0.0.1', () => {
            resolve((server.address() as net.AddressInfo).port);
          });
        }),
        close: () => new Promise<void>(resolve => {
          for (const s of sockets) s.destroy();
          server.close(() => resolve());
        })
      };
    }

    async function reserveClosedPort(): Promise<number> {
      const tmp = net.createServer();
      await new Promise<void>(resolve => tmp.listen(0, '127.0.0.1', resolve));
      const { port } = tmp.address() as net.AddressInfo;
      await new Promise<void>(resolve => tmp.close(() => resolve()));
      return port;
    }

    async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      while (!predicate()) {
        if (Date.now() > deadline) {
          throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
        }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }

    it('re-picks off a dead node onto a live node and preserves parked listeners', async function () {
      this.timeout(8000);

      const subscribedChannels: string[] = [];
      const deadPort = await reserveClosedPort();
      let livePort = 0;

      const live = createMockRedisServer(
        () => buildSlotsReply([
          { from: 0, to: 8191, port: deadPort, id: 'dead1' },
          { from: 8192, to: 16383, port: livePort, id: 'live1' }
        ]),
        subscribedChannels
      );
      livePort = await live.listen();

      const origRandom = Math.random;
      let slots: TestSlots | undefined;
      try {
        slots = new RedisClusterSlots({
          rootNodes: [{ socket: { host: '127.0.0.1', port: livePort } }],
          defaults: {
            socket: { reconnectStrategy: () => 25, connectTimeout: 200 },
            disableClientInfo: true
          },
          minimizeConnections: true,
          topologyRefreshOnReconnectionAttemptStrategy: 40,
          RESP: 2 as const
        }, () => true, 'test-repick');

        await slots.connect();

        // Force the initial pub/sub pick onto the dead shard (index 0)
        Math.random = () => 0;
        const firstAttempt = slots.getPubSubClient(false);
        Math.random = origRandom;

        assert.equal(slots.pubSubNode?.address, `127.0.0.1:${deadPort}`);

        // Park a listener in toResubscribe on the dead pin (simulating a
        // prior move/failover whose resubscribe landed on an unreachable node)
        const listener = () => {};
        slots.pubSubNode!.toResubscribe = {
          [PUBSUB_TYPE.CHANNELS]: new Map([['news', { buffers: new Set(), strings: new Set([listener]) }]]),
          [PUBSUB_TYPE.PATTERNS]: new Map()
        };

        // The dead node emits `reconnecting`, triggering a topology refresh
        // which releases the dead pin, re-picks the live node, carries over
        // `toResubscribe`, and lets the unbounded waiter follow the new pin.
        const liveClient = await firstAttempt;

        assert.equal(slots.pubSubNode?.address, `127.0.0.1:${livePort}`);
        assert.equal(liveClient, slots.pubSubNode?.client);
        assert.equal(liveClient.isReady, true);

        await waitFor(() => subscribedChannels.includes('news'));
        assert.ok(
          liveClient.getPubSubListeners(PUBSUB_TYPE.CHANNELS).has('news'),
          'parked channel listener must survive re-pick onto the live node'
        );
      } finally {
        Math.random = origRandom;
        slots?.destroy();
        await live.close();
      }
    });

    it('unbounded getPubSubClient(false) follows a cleared pin when no listeners were parked', async function () {
      this.timeout(8000);

      const subscribedChannels: string[] = [];
      const deadPort = await reserveClosedPort();
      let livePort = 0;

      const live = createMockRedisServer(
        () => buildSlotsReply([
          { from: 0, to: 8191, port: deadPort, id: 'dead1' },
          { from: 8192, to: 16383, port: livePort, id: 'live1' }
        ]),
        subscribedChannels
      );
      livePort = await live.listen();

      const origRandom = Math.random;
      let slots: TestSlots | undefined;
      try {
        slots = new RedisClusterSlots({
          rootNodes: [{ socket: { host: '127.0.0.1', port: livePort } }],
          defaults: {
            socket: { reconnectStrategy: () => 25, connectTimeout: 200 },
            disableClientInfo: true
          },
          minimizeConnections: true,
          topologyRefreshOnReconnectionAttemptStrategy: 40,
          RESP: 2 as const
        }, () => true, 'test-waiter-follow');

        await slots.connect();

        // Force initial pick onto the dead node with no parked listeners
        Math.random = () => 0;
        const internalWaiter = slots.getPubSubClient(false);
        Math.random = origRandom;

        assert.equal(slots.pubSubNode?.address, `127.0.0.1:${deadPort}`);

        // Once the refresh clears the dead pin, internalWaiter must NOT reject
        // with ClientClosedError; it must follow through and connect to livePort.
        const client = await internalWaiter;
        assert.equal(slots.pubSubNode?.address, `127.0.0.1:${livePort}`);
        assert.equal(client.isReady, true);
      } finally {
        Math.random = origRandom;
        slots?.destroy();
        await live.close();
      }
    });

    it('keeps the pubSubNode pin on a single-node cluster when no other candidate exists', async function () {
      this.timeout(8000);

      const subscribedChannels: string[] = [];
      const deadPort = await reserveClosedPort();

      // Discovery server advertises a single-node topology pointing to deadPort
      const discovery = createMockRedisServer(
        () => buildSlotsReply([{ from: 0, to: 16383, port: deadPort, id: 'only1' }]),
        subscribedChannels
      );
      const discoveryPort = await discovery.listen();

      let slots: TestSlots | undefined;
      try {
        slots = new RedisClusterSlots({
          rootNodes: [{ socket: { host: '127.0.0.1', port: discoveryPort } }],
          defaults: {
            socket: { reconnectStrategy: () => 25, connectTimeout: 200 },
            disableClientInfo: true
          },
          minimizeConnections: true,
          topologyRefreshOnReconnectionAttemptStrategy: 40,
          RESP: 2 as const
        }, () => true, 'test-single-node');

        await slots.connect();

        const waiter = slots.getPubSubClient(false);
        waiter.catch(() => {});

        const originalPin = slots.pubSubNode;
        assert.equal(originalPin?.address, `127.0.0.1:${deadPort}`);

        // Wait until at least one reconnection attempt has been recorded, then
        // explicitly rediscover — with no alternative candidate, the pin stays.
        await new Promise(resolve => setTimeout(resolve, 120));
        await slots.rediscover();

        assert.equal(
          slots.pubSubNode,
          originalPin,
          'single-node cluster must keep its pubSubNode pin'
        );
      } finally {
        slots?.destroy();
        await discovery.close();
      }
    });

    it('does not re-pick when topologyRefreshOnReconnectionAttemptStrategy is false', async function () {
      this.timeout(8000);

      const subscribedChannels: string[] = [];
      const deadPort = await reserveClosedPort();
      let livePort = 0;

      const live = createMockRedisServer(
        () => buildSlotsReply([
          { from: 0, to: 8191, port: deadPort, id: 'dead1' },
          { from: 8192, to: 16383, port: livePort, id: 'live1' }
        ]),
        subscribedChannels
      );
      livePort = await live.listen();

      const origRandom = Math.random;
      let slots: TestSlots | undefined;
      try {
        slots = new RedisClusterSlots({
          rootNodes: [{ socket: { host: '127.0.0.1', port: livePort } }],
          defaults: {
            socket: { reconnectStrategy: () => 25, connectTimeout: 200 },
            disableClientInfo: true
          },
          minimizeConnections: true,
          topologyRefreshOnReconnectionAttemptStrategy: false,
          RESP: 2 as const
        }, () => true, 'test-repick-disabled');

        await slots.connect();

        Math.random = () => 0;
        const waiter = slots.getPubSubClient(false);
        Math.random = origRandom;
        waiter.catch(() => {});

        const originalPin = slots.pubSubNode;
        assert.equal(originalPin?.address, `127.0.0.1:${deadPort}`);

        await new Promise(resolve => setTimeout(resolve, 120));
        await slots.rediscover();

        assert.equal(
          slots.pubSubNode,
          originalPin,
          'pubSubNode must not re-pick when topologyRefreshOnReconnectionAttemptStrategy is false'
        );
      } finally {
        Math.random = origRandom;
        slots?.destroy();
        await live.close();
      }
    });

    it('cancels unbounded getPubSubClient(false) when removeAllPubSubListeners() drains the cluster', async function () {
      this.timeout(8000);

      const subscribedChannels: string[] = [];
      const deadPort = await reserveClosedPort();
      let livePort = 0;

      const live = createMockRedisServer(
        () => buildSlotsReply([
          { from: 0, to: 8191, port: deadPort, id: 'dead1' },
          { from: 8192, to: 16383, port: livePort, id: 'live1' }
        ]),
        subscribedChannels
      );
      livePort = await live.listen();

      const origRandom = Math.random;
      let slots: TestSlots | undefined;
      try {
        slots = new RedisClusterSlots({
          rootNodes: [{ socket: { host: '127.0.0.1', port: livePort } }],
          defaults: {
            socket: { reconnectStrategy: () => 25, connectTimeout: 200 },
            disableClientInfo: true
          },
          minimizeConnections: true,
          RESP: 2 as const
        }, () => true, 'test-drain-cancel');

        await slots.connect();

        Math.random = () => 0;
        const internalWaiter = slots.getPubSubClient(false);
        Math.random = origRandom;

        assert.equal(slots.pubSubNode?.address, `127.0.0.1:${deadPort}`);

        // Explicit listener handoff (e.g. multi-db switch) drains pub/sub while keeping the cluster open
        slots.removeAllPubSubListeners();

        await assert.rejects(internalWaiter, ClientClosedError);
        assert.equal(
          slots.pubSubNode,
          undefined,
          'drained cluster must not recreate a pubSubNode pin for a cancelled recovery waiter'
        );
      } finally {
        Math.random = origRandom;
        slots?.destroy();
        await live.close();
      }
    });

    it('executeUnsubscribeCommand does not clear the replacement pin when unsubscribing one of two channels during reconnect', async function () {
      this.timeout(8000);

      const subscribedA: string[] = [];
      const subscribedB: string[] = [];
      let portA = 0;
      let portB = 0;

      const slotsReply = () => buildSlotsReply([
        { from: 0, to: 8191, port: portA, id: 'nodeA' },
        { from: 8192, to: 16383, port: portB, id: 'nodeB' }
      ]);

      const serverA = createMockRedisServer(slotsReply, subscribedA);
      const serverB = createMockRedisServer(slotsReply, subscribedB);
      portA = await serverA.listen();
      portB = await serverB.listen();

      const origRandom = Math.random;
      let slots: TestSlots | undefined;
      try {
        slots = new RedisClusterSlots({
          rootNodes: [{ socket: { host: '127.0.0.1', port: portB } }],
          defaults: {
            socket: { reconnectStrategy: () => 25, connectTimeout: 200 },
            disableClientInfo: true
          },
          minimizeConnections: true,
          topologyRefreshOnReconnectionAttemptStrategy: 40,
          RESP: 2 as const
        }, () => true, 'test-unsub-identity');

        await slots.connect();

        // Pin pubSubNode onto nodeA and subscribe to two channels
        Math.random = () => 0;
        const clientA = await slots.getPubSubClient();
        Math.random = origRandom;

        assert.equal(slots.pubSubNode?.address, `127.0.0.1:${portA}`);
        await clientA.subscribe('ch1', () => {});
        await clientA.subscribe('ch2', () => {});

        // Drop nodeA so the pin enters reconnecting, then queue an unsubscribe
        // for ch1 while ch2 remains subscribed.
        await serverA.close();
        await waitFor(() => !clientA.isReady);

        const unsubPromise = slots.executeUnsubscribeCommand(c => c.unsubscribe('ch1'));
        await unsubPromise;

        // Background topology refresh re-picks onto nodeB; executeUnsubscribeCommand
        // resolving on the drained clientA must NOT clear the new nodeB pin, and
        // ch2 must survive on nodeB.
        await waitFor(() => slots!.pubSubNode?.address === `127.0.0.1:${portB}` && slots!.pubSubNode.client.isReady);
        await waitFor(() => subscribedB.includes('ch2'));

        assert.equal(slots.pubSubNode?.address, `127.0.0.1:${portB}`);
        assert.ok(
          slots.pubSubNode!.client.getPubSubListeners(PUBSUB_TYPE.CHANNELS).has('ch2'),
          'untouched channel ch2 must survive re-pick'
        );
        assert.equal(
          slots.pubSubNode!.client.getPubSubListeners(PUBSUB_TYPE.CHANNELS).has('ch1'),
          false,
          'unsubscribed channel ch1 must not be carried over'
        );
      } finally {
        Math.random = origRandom;
        slots?.destroy();
        await serverA.close();
        await serverB.close();
      }
    });

    it('carries an in-flight unacknowledged subscribe queued on a reconnecting pin onto the new node', async function () {
      this.timeout(8000);

      const subscribedA: string[] = [];
      const subscribedB: string[] = [];
      let portA = 0;
      let portB = 0;

      const slotsReply = () => buildSlotsReply([
        { from: 0, to: 8191, port: portA, id: 'nodeA' },
        { from: 8192, to: 16383, port: portB, id: 'nodeB' }
      ]);

      const serverA = createMockRedisServer(slotsReply, subscribedA);
      const serverB = createMockRedisServer(slotsReply, subscribedB);
      portA = await serverA.listen();
      portB = await serverB.listen();

      const origRandom = Math.random;
      let slots: TestSlots | undefined;
      try {
        slots = new RedisClusterSlots({
          rootNodes: [{ socket: { host: '127.0.0.1', port: portB } }],
          defaults: {
            socket: { reconnectStrategy: () => 25, connectTimeout: 200 },
            disableClientInfo: true
          },
          minimizeConnections: true,
          topologyRefreshOnReconnectionAttemptStrategy: 40,
          RESP: 2 as const
        }, () => true, 'test-inflight-sub');

        await slots.connect();

        // Pin pubSubNode onto nodeA and establish an initial subscription
        Math.random = () => 0;
        const clientA = await slots.getPubSubClient();
        Math.random = origRandom;

        await clientA.subscribe('ch1', () => {});

        // Drop nodeA so clientA is reconnecting, then queue a second subscribe
        // that cannot be acknowledged by nodeA before the re-pick runs.
        await serverA.close();
        await waitFor(() => !clientA.isReady);

        const pendingSub = clientA.subscribe('ch2', () => {});
        pendingSub.catch(() => {});

        await waitFor(() => slots!.pubSubNode?.address === `127.0.0.1:${portB}` && slots!.pubSubNode.client.isReady);
        await waitFor(() => subscribedB.includes('ch1') && subscribedB.includes('ch2'));

        const listeners = slots.pubSubNode!.client.getPubSubListeners(PUBSUB_TYPE.CHANNELS);
        assert.ok(listeners.has('ch1'), 'previously acknowledged channel must land on the new node');
        assert.ok(listeners.has('ch2'), 'queued unacknowledged channel must land on the new node');
      } finally {
        Math.random = origRandom;
        slots?.destroy();
        await serverA.close();
        await serverB.close();
      }
    });
  });

  describe('relocating unsent commands when discovery retires a node (#3735)', () => {
    // A node planted at another address is not in this one-shard topology, so
    // rediscover() destroys it in the "Keep only the nodes that are still in use" loop.
    let mockServer: net.Server;
    let mockPort: number;

    before(async () => {
      mockServer = net.createServer(socket => {
        socket.on('data', chunk => {
          const text = chunk.toString();
          if (/CLUSTER\r\n\$5\r\nSLOTS/i.test(text)) {
            const port = String(mockPort);
            socket.write(
              `*1\r\n*3\r\n:0\r\n:16383\r\n*3\r\n$9\r\n127.0.0.1\r\n:${port}\r\n$5\r\nnode1\r\n`
            );
            return;
          }
          socket.write('+OK\r\n');
        });
      });

      await new Promise<void>((resolve, reject) => {
        mockServer.on('error', reject);
        mockServer.listen(0, '127.0.0.1', () => {
          mockPort = (mockServer.address() as net.AddressInfo).port;
          resolve();
        });
      });
    });

    after(done => mockServer.close(done));

    type TestSlots = RedisClusterSlots<
      Record<string, never>,
      Record<string, never>,
      Record<string, never>,
      2,
      Record<string, never>
    >;

    function createSlots() {
      return new RedisClusterSlots({
        rootNodes: [{ socket: { host: '127.0.0.1', port: mockPort } }],
        defaults: {
          socket: { reconnectStrategy: false, connectTimeout: 500 },
          disableClientInfo: true,
        },
        minimizeConnections: true,
        RESP: 2 as const,
      }, () => true, 'test-cluster') as TestSlots;
    }

    function plantRetiredNode(slots: TestSlots, queue: RedisCommandsQueue) {
      const retiredClient = {
        _clientId: 'retired-node',
        destroy() {
          // Same as RedisClient.destroy(): flush whatever is still on this queue.
          queue.flushAll(new DisconnectsClientError());
        },
        _getQueue: () => queue,
        _unpause: () => {},
      };
      slots.nodeByAddress.set('127.0.0.1:9999', {
        address: '127.0.0.1:9999',
        host: '127.0.0.1',
        port: 9999,
        id: 'retired',
        readonly: false,
        client: retiredClient,
      } as unknown as ShardNode<
        Record<string, never>,
        Record<string, never>,
        Record<string, never>,
        2,
        Record<string, never>
      >);
      return retiredClient;
    }

    it('prepends never-sent queued commands onto the new slot owner instead of rejecting them', async function () {
      this.timeout(5000);

      const slots = createSlots();
      await slots.connect();

      try {
        const dest = slots.masters[0];
        const destClient = await slots.nodeClient(dest);
        const destQueue = destClient._getQueue();
        const prepended: CommandToWrite[] = [];
        const originalPrepend = destQueue.prependCommandsToWrite.bind(destQueue);
        destQueue.prependCommandsToWrite = (commands: CommandToWrite[]) => {
          prepended.push(...commands);
          originalPrepend(commands);
        };

        const retiredQueue = new RedisCommandsQueue(2, null, () => {}, 'retired-node');
        plantRetiredNode(slots, retiredQueue);

        const unsent = retiredQueue.addCommand(['HSET', 'demo', 'during', '1'], { slotNumber: 0 });

        await slots.rediscover();

        assert.equal(slots.nodeByAddress.has('127.0.0.1:9999'), false,
          'the retired node must be removed from the topology');
        assert.equal(prepended.length, 1, 'the unsent command must be prepended onto the new slot owner');
        assert.deepEqual(prepended[0].args, ['HSET', 'demo', 'during', '1']);

        // The relocated command is written by the destination client; the fake
        // server replies +OK. Before the fix, destroy() flushed it with
        // DisconnectsClientError and this rejects.
        assert.equal(await unsent, 'OK');
      } finally {
        slots.destroy();
      }
    });

    it('still rejects the queued tail of a chain that was already partially sent', async function () {
      this.timeout(5000);

      const slots = createSlots();
      await slots.connect();

      try {
        const dest = slots.masters[0];
        const destClient = await slots.nodeClient(dest);
        const destQueue = destClient._getQueue();
        const prepended: CommandToWrite[] = [];
        const originalPrepend = destQueue.prependCommandsToWrite.bind(destQueue);
        destQueue.prependCommandsToWrite = (commands: CommandToWrite[]) => {
          prepended.push(...commands);
          originalPrepend(commands);
        };

        const retiredQueue = new RedisCommandsQueue(2, null, () => {}, 'retired-node');
        plantRetiredNode(slots, retiredQueue);

        const chainId = Symbol('in-flight MULTI');
        const multi = retiredQueue.addCommand(['MULTI'], { chainId, slotNumber: 0 });
        const set = retiredQueue.addCommand(['SET', 'k', 'v'], { chainId, slotNumber: 0 });
        const exec = retiredQueue.addCommand(['EXEC'], { chainId, slotNumber: 0 });
        const relocatable = retiredQueue.addCommand(['HSET', 'demo', 'during', '1'], { slotNumber: 0 });

        const writer = retiredQueue.commandsToWrite();
        writer.next(); // MULTI is now in #waitingForReply; SET/EXEC are the in-flight tail

        await slots.rediscover();

        await assert.rejects(multi, DisconnectsClientError);
        await assert.rejects(set, DisconnectsClientError);
        await assert.rejects(exec, DisconnectsClientError);

        assert.equal(prepended.length, 1, 'only the never-sent, unrelated command is relocatable');
        assert.deepEqual(prepended[0].args, ['HSET', 'demo', 'during', '1']);
        assert.equal(await relocatable, 'OK');
      } finally {
        slots.destroy();
      }
    });

    it('still rejects commands already sent and awaiting a reply', async function () {
      this.timeout(5000);

      const slots = createSlots();
      await slots.connect();

      try {
        const retiredQueue = new RedisCommandsQueue(2, null, () => {}, 'retired-node');
        plantRetiredNode(slots, retiredQueue);

        const inflight = retiredQueue.addCommand(['PING'], { slotNumber: 0 });
        const writer = retiredQueue.commandsToWrite();
        writer.next(); // PING is in #waitingForReply, out of extractAllCommands()'s view

        await slots.rediscover();

        await assert.rejects(inflight, DisconnectsClientError);
      } finally {
        slots.destroy();
      }
    });
  });
});
