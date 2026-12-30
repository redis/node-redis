import { strict as assert } from 'node:assert';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { once } from 'node:events';
import { spy, stub, useFakeTimers, type SinonStub } from 'sinon';
import testUtils, { GLOBAL, blockSetImmediate } from '../test-utils';
import { RESP_TYPES } from '../RESP/decoder';
import { RedisClientPool } from './pool';
import { AbortError, ClientClosedError, TimeoutError } from '../errors';
import { BasicPooledClientSideCache } from './cache';
import RedisClient, { type RedisClientType } from './index';

describe('RedisClientPool', () => {
  it('chained withCommandOptions(...).withTypeMapping(...) preserves earlier overrides at dispatch', () => {
    // Regression: pool's `_commandOptionsProxy` had two related bugs.
    // First, it built `_commandOptions` via `Object.create(...)`, leaving earlier
    // keys on the prototype where the dispatch-time spread silently dropped them.
    // Second, `withTypeMapping`/`withAbortSignal`/`asap` called the helper via
    // `this._self.#commandOptionsProxy(...)`, so even the prototype chain was
    // discarded — the helper saw the original pool's `_commandOptions`, not the
    // prior proxy's.
    const pool = RedisClientPool.create({});
    const proxy = pool
      .withCommandOptions({ asap: true })
      .withTypeMapping({ [RESP_TYPES.SIMPLE_STRING]: Buffer });
    type WithOptions = { _commandOptions?: { asap?: boolean; typeMapping?: unknown } };
    const ownKeys = { ...(proxy as unknown as WithOptions)._commandOptions };
    assert.equal(ownKeys.asap, true);
    assert.deepEqual(ownKeys.typeMapping, { [RESP_TYPES.SIMPLE_STRING]: Buffer });
  });

  it('initializes _commandOptions from clientOptions.commandOptions', () => {
    // Regression: when constructor commandOptions weren't propagated to the pool's own
    // _commandOptions, the typeMapping equality check in client._executeCommand
    // failed and silently bypassed client-side cache for pools.
    const commandOptions = { typeMapping: {} };
    const pool = RedisClientPool.create({ commandOptions });
    const internal = Object.getPrototypeOf(pool) as { _commandOptions?: typeof commandOptions };
    assert.equal(internal._commandOptions, commandOptions);
  });

  it('should not have HOTKEYS commands (requires session affinity)', () => {
    // HOTKEYS commands require session affinity and are only available on standalone clients
    const pool = RedisClientPool.create({}) as unknown as Record<string, unknown>;
    assert.equal(pool.hotkeysStart, undefined);
    assert.equal(pool.hotkeysStop, undefined);
    assert.equal(pool.hotkeysGet, undefined);
    assert.equal(pool.hotkeysReset, undefined);
    assert.equal(pool.HOTKEYS_START, undefined);
    assert.equal(pool.HOTKEYS_STOP, undefined);
    assert.equal(pool.HOTKEYS_GET, undefined);
    assert.equal(pool.HOTKEYS_RESET, undefined);
  });

  testUtils.testWithClientPool('sendCommand', async pool => {
    assert.equal(
      await pool.sendCommand(['PING']),
      'PONG'
    );
  }, GLOBAL.SERVERS.OPEN);

  testUtils.testWithClientPool('withTypeMapping override reaches raw sendCommand', async pool => {
    // Regression for `pool.ts:534-535`: pool.sendCommand now merges its own
    // `_commandOptions` (which a `withCommandOptions` proxy overrides) before
    // dispatching to the leased client.
    const typed = pool.withTypeMapping({
      [RESP_TYPES.SIMPLE_STRING]: Buffer
    });
    const resp = await typed.sendCommand(['PING']);
    assert.deepEqual(resp, Buffer.from('PONG'));
  }, GLOBAL.SERVERS.OPEN);

  testUtils.testWithClientPool('withTypeMapping override reaches typed commands', async pool => {
    const typed = pool.withTypeMapping({
      [RESP_TYPES.SIMPLE_STRING]: Buffer
    });
    const resp = await typed.ping();
    assert.deepEqual(resp, Buffer.from('PONG'));
  }, GLOBAL.SERVERS.OPEN);

  // Regression: pickBatchOptions dropped typeMapping, so batch replies were decoded as strings.
  testUtils.testWithClientPool('withTypeMapping override reaches multi() replies', async pool => {
    const value = Buffer.from([0x89, 0x50, 0xff, 0xfe, 0x00, 0x01]);
    await pool.set('key', value);
    const typed = pool.withTypeMapping({
      [RESP_TYPES.BLOB_STRING]: Buffer
    });
    assert.deepEqual(await typed.multi().get('key').execAsPipeline(), [value]);
    assert.deepEqual(await typed.multi().get('key').exec(), [value]);
  }, GLOBAL.SERVERS.OPEN);

  testUtils.testWithClientPool('constructor commandOptions reach sendCommand without an explicit proxy', async pool => {
    // The stated motivation for storing `_commandOptions` on the pool at
    // construction was that the typeMapping needs to reach dispatch — the
    // earlier internal-shape test only proved the property is stored.
    const resp = await pool.sendCommand(['PING']);
    assert.deepEqual(resp, Buffer.from('PONG'));
  }, {
    ...GLOBAL.SERVERS.OPEN,
    clientOptions: {
      commandOptions: {
        typeMapping: {
          [RESP_TYPES.SIMPLE_STRING]: Buffer
        }
      }
    }
  });

  testUtils.testWithClientPool('multi sendCommand', async pool => {
    assert.deepEqual(
      await pool.multi()
        .sendCommand(['SET', 'key', 'value'])
        .sendCommand(['GET', 'key'])
        .exec(),
      ['OK', 'value']
    );
  }, GLOBAL.SERVERS.OPEN);

  testUtils.testWithClientPool('execAsPipeline forwards the selected database', async pool => {
    // Regression: `MULTI()` handed the `selectedDB` argument to `_executeMulti` but
    // called `_executePipeline` without it, so a `select()` made inside an
    // `execAsPipeline()` never reached that connection's `#selectedDB`. The handshake
    // only re-issues `SELECT` while `#selectedDB !== 0`, so once the connection
    // reconnected it silently fell back to database 0 — while the `exec()` path, which
    // does receive the argument, stayed on the selected database.
    const seen: Array<number | undefined> = [],
      original = RedisClient.prototype._executePipeline;
    RedisClient.prototype._executePipeline = function (this: RedisClient, commands, selectedDB, slotNumber) {
      seen.push(selectedDB);
      return original.call(this, commands, selectedDB, slotNumber);
    } as typeof original;

    try {
      await pool.multi().select(2).set('execAsPipeline-database', 'value').execAsPipeline();
    } finally {
      RedisClient.prototype._executePipeline = original;
    }

    assert.deepEqual(seen, [2], 'execAsPipeline must forward the selected database');
  }, GLOBAL.SERVERS.OPEN);

  describe('batch timeout', () => {
    testUtils.testWithClientPool('per-call timeout reaches queued batches', async pool => {
      const withTimeout = pool.withCommandOptions({ timeout: 5 });
      const start = Date.now();
      await blockSetImmediate(async () => {
        await assert.rejects(withTimeout.multi().ping().exec(), TimeoutError);
        await assert.rejects(withTimeout.multi().ping().execAsPipeline(), TimeoutError);
      });
      assert.ok(Date.now() - start < 1000, 'the pooled client default timeout was used');
    }, GLOBAL.SERVERS.OPEN);

    testUtils.testWithClientPool('abortSignal reaches queued batches', async pool => {
      await blockSetImmediate(async () => {
        await assert.rejects(pool.withAbortSignal(AbortSignal.timeout(5)).multi().ping().exec(), AbortError);
        await assert.rejects(pool.withAbortSignal(AbortSignal.timeout(5)).multi().ping().execAsPipeline(), AbortError);
      });
      assert.equal(await pool.set('key', 'value'), 'OK');
    }, GLOBAL.SERVERS.OPEN);

    testUtils.testWithClientPool('timeout: undefined keeps a queued batch waiting', async pool => {
      const withoutTimeout = pool.withCommandOptions({ timeout: undefined });
      let exec: Promise<unknown> | undefined;
      let settled = false;
      await blockSetImmediate(async () => {
        exec = withoutTimeout.multi().ping().exec();
        exec.finally(() => { settled = true; }).catch(() => {});
        await new Promise(resolve => setTimeout(resolve, 20));
      });

      assert.equal(settled, false);
    }, {
      ...GLOBAL.SERVERS.OPEN,
      clientOptions: {
        commandOptions: {
          timeout: 5
        }
      }
    });
  });

  testUtils.testWithClientPool('close', async pool => {
    assert.equal(pool.isOpen, true, 'pool should be open before close');
    await pool.close();
    assert.equal(pool.totalClients, 0, 'totalClients should be 0 after close');
    assert.equal(pool.isOpen, false, 'isOpen should be false after close');
  }, GLOBAL.SERVERS.OPEN);

  testUtils.testWithClientPool('destroy', async pool => {
    assert.equal(pool.isOpen, true, 'pool should be open before destroy');
    pool.destroy();
    assert.equal(pool.totalClients, 0, 'totalClients should be 0 after destroy');
    assert.equal(pool.isOpen, false, 'isOpen should be false after destroy');
  }, GLOBAL.SERVERS.OPEN);

  describe('connect after destroy with tasks in flight', () => {
    // Regression: a task that settled after destroy() put its destroyed member back in the pool, so
    // after connect() the pool held more members than maximum and kept handing out the dead ones.
    function runTwoTasks(pool: { execute(fn: () => Promise<void>): Promise<void> }) {
      let release!: () => void;
      const settled = new Promise<void>(resolve => release = resolve);
      const tasks = Promise.all([pool.execute(() => settled), pool.execute(() => settled)]);
      return { release, tasks };
    }

    testUtils.testWithClientPool('does not reuse the destroyed members once their tasks settle', async pool => {
      const { release, tasks } = runTwoTasks(pool);
      pool.destroy();
      release();
      await tasks;
      await pool.connect();

      for (let i = 0; i < 6; i++) {
        assert.equal(await pool.ping(), 'PONG');
      }
      assert.equal(pool.totalClients, 2);
    }, {
      ...GLOBAL.SERVERS.OPEN,
      poolOptions: { minimum: 2, maximum: 2 }
    });

    testUtils.testWithClientPool('does not reuse the destroyed members when their tasks settle after connect', async pool => {
      const { release, tasks } = runTwoTasks(pool);
      pool.destroy();
      await pool.connect();
      release();
      await tasks;

      for (let i = 0; i < 6; i++) {
        assert.equal(await pool.ping(), 'PONG');
      }
      assert.equal(pool.totalClients, 2);
    }, {
      ...GLOBAL.SERVERS.OPEN,
      poolOptions: { minimum: 2, maximum: 2 }
    });

    testUtils.testWithClientPool('does not hand a waiter queued after connect to a destroyed member', async pool => {
      let releaseOld!: () => void;
      const oldTask = pool.execute(() => new Promise<void>(resolve => releaseOld = resolve));
      pool.destroy();
      await pool.connect();

      let releaseNew!: () => void;
      const newTask = pool.execute(() => new Promise<void>(resolve => releaseNew = resolve));
      const waiter = pool.ping();
      releaseOld();
      await oldTask;
      releaseNew();
      await newTask;

      assert.equal(await waiter, 'PONG');
    }, {
      ...GLOBAL.SERVERS.OPEN,
      poolOptions: { minimum: 1, maximum: 1 }
    });

    testUtils.testWithClientPool('settles a close() that destroy() interrupts', async pool => {
      let release!: () => void;
      const task = pool.execute(() => new Promise<void>(resolve => release = resolve));
      const closing = pool.close();
      // close() starts waiting for the in-use member on a later tick
      await new Promise(resolve => setImmediate(resolve));
      pool.destroy();
      release();
      await task;

      let timer!: NodeJS.Timeout;
      const timedOut = new Promise<string>(resolve => timer = setTimeout(() => resolve('timed out'), 1000));
      try {
        assert.equal(await Promise.race([closing.then(() => 'closed'), timedOut]), 'closed');
      } finally {
        clearTimeout(timer);
      }
    }, {
      ...GLOBAL.SERVERS.OPEN,
      poolOptions: { minimum: 1, maximum: 1 }
    });

    // Regression: the close() that destroy() interrupted still ran its cleanup after the connect() that
    // followed, so the pool reported closed, and the next connect() opened members past maximum.
    async function assertConnectedWithin(pool: {
      isOpen: boolean;
      isClosing: boolean;
      totalClients: number;
      ping(): Promise<unknown>;
      connect(): Promise<unknown>;
    }, maximum: number) {
      assert.equal(pool.isOpen, true);
      assert.equal(pool.isClosing, false);
      assert.equal(await pool.ping(), 'PONG');
      await pool.connect();
      assert.equal(await pool.ping(), 'PONG');
      assert.ok(pool.totalClients <= maximum, `${pool.totalClients} clients, maximum ${maximum}`);
    }

    testUtils.testWithClientPool('keeps the pool that connect() opens after destroy() interrupts a waiting close()', async pool => {
      let release!: () => void;
      const task = pool.execute(() => new Promise<void>(resolve => release = resolve));
      const closing = pool.close();
      // close() starts waiting for the in-use member on a later tick
      await new Promise(resolve => setImmediate(resolve));
      pool.destroy();
      await pool.connect();
      release();
      await task;
      await closing;

      await assertConnectedWithin(pool, 2);
    }, {
      ...GLOBAL.SERVERS.OPEN,
      poolOptions: { minimum: 2, maximum: 2 }
    });

    testUtils.testWithClientPool('keeps the pool that connect() opens right after close() and destroy()', async pool => {
      const closing = pool.close();
      pool.destroy();
      await pool.connect();
      await closing;

      await assertConnectedWithin(pool, 2);
    }, {
      ...GLOBAL.SERVERS.OPEN,
      poolOptions: { minimum: 2, maximum: 2 }
    });

    testUtils.testWithClientPool('settles a close() that destroy() interrupts when the cache cleanup throws', async pool => {
      pool.clientSideCache!.onPoolClose = () => {
        throw new Error('cache cleanup failed');
      };
      let release!: () => void;
      const task = pool.execute(() => new Promise<void>(resolve => release = resolve));
      const closing = pool.close();
      // close() starts waiting for the in-use member on a later tick
      await new Promise(resolve => setImmediate(resolve));
      assert.throws(() => pool.destroy(), /cache cleanup failed/);
      release();
      await task;

      let timer!: NodeJS.Timeout;
      const timedOut = new Promise<string>(resolve => timer = setTimeout(() => resolve('timed out'), 1000));
      try {
        assert.equal(await Promise.race([closing.then(() => 'closed'), timedOut]), 'closed');
      } finally {
        clearTimeout(timer);
      }
      assert.equal(pool.isOpen, false);
      assert.equal(pool.totalClients, 0);
    }, {
      ...GLOBAL.SERVERS.OPEN,
      poolOptions: {
        minimum: 1,
        maximum: 1,
        clientSideCache: new BasicPooledClientSideCache({})
      }
    });

    testUtils.testWithClientPool('settles a close() that destroy() interrupts when a member teardown throws', async pool => {
      let member!: RedisClientType;
      let release!: () => void;
      const task = pool.execute(client => {
        member = client as unknown as RedisClientType;
        return new Promise<void>(resolve => release = resolve);
      });
      const closing = pool.close();
      // close() starts waiting for the in-use member on a later tick
      await new Promise(resolve => setImmediate(resolve));
      const destroy = stub(member, 'destroy').throws(new Error('dispose failed'));
      try {
        assert.throws(() => pool.destroy(), /dispose failed/);
      } finally {
        destroy.restore();
      }
      member.destroy();
      release();
      await task.catch(() => {});

      let timer!: NodeJS.Timeout;
      const timedOut = new Promise<string>(resolve => timer = setTimeout(() => resolve('timed out'), 1000));
      try {
        assert.equal(await Promise.race([closing.then(() => 'closed'), timedOut]), 'closed');
      } finally {
        clearTimeout(timer);
      }
      assert.equal(pool.isOpen, false);
      assert.equal(pool.totalClients, 0);
    }, {
      ...GLOBAL.SERVERS.OPEN,
      poolOptions: { minimum: 1, maximum: 1 }
    });

    testUtils.testWithClientPool('closes every member when one teardown throws', async pool => {
      const tick = () => new Promise(resolve => setImmediate(resolve));
      const members = await Promise.all([
        pool.execute(async client => { await tick(); return client; }),
        pool.execute(async client => { await tick(); return client; })
      ]);
      assert.notEqual(members[0], members[1]);
      const destroys = members.map(member => stub(member, 'destroy').throws(new Error('dispose failed')));
      try {
        assert.throws(() => pool.destroy(), /dispose failed/);
        for (const destroy of destroys) {
          assert.ok(destroy.calledOnce);
        }
      } finally {
        for (const destroy of destroys) {
          destroy.restore();
        }
      }
      for (const member of members) {
        member.destroy();
      }
      assert.equal(pool.isOpen, false);
    }, {
      ...GLOBAL.SERVERS.OPEN,
      poolOptions: { minimum: 2, maximum: 2 }
    });

    // Regression: a member still connecting when destroy() ran removed its stale node from the list that
    // connect() had refilled, so the pool lost count of a member in use and opened more than maximum.
    testUtils.testWithClientPool('keeps the pool that connect() opens when a member destroy() closed mid-connect fails', async pool => {
      let failConnect!: (err: Error) => void;
      const connect = stub(RedisClient.prototype, 'connect');
      connect.callThrough();
      connect.onFirstCall().returns(new Promise((_, reject) => failConnect = reject));
      try {
        let release!: () => void;
        const task = pool.execute(() => new Promise<void>(resolve => release = resolve));
        // the busy member makes the pool open a second one, which stays connecting
        const waiter = pool.execute(client => client.ping());
        assert.equal(pool.clientsInUse, 2);
        pool.destroy();
        await assert.rejects(waiter, ClientClosedError);
        release();
        await task;
        await pool.connect();

        let releaseNew!: () => void;
        const newTask = pool.execute(() => new Promise<void>(resolve => releaseNew = resolve));
        failConnect(new Error('connect failed'));
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(await Promise.all([pool.ping(), pool.ping()]), ['PONG', 'PONG']);
        releaseNew();
        await newTask;

        await assertConnectedWithin(pool, 2);
      } finally {
        connect.restore();
      }
    }, {
      ...GLOBAL.SERVERS.OPEN,
      poolOptions: { minimum: 1, maximum: 2 }
    });

    testUtils.testWithClientPool('keeps the pool that connect() opens when the connect() destroy() interrupted fails', async pool => {
      await pool.close();
      let failConnect!: (err: Error) => void;
      const connect = stub(RedisClient.prototype, 'connect');
      connect.callThrough();
      connect.onFirstCall().returns(new Promise((_, reject) => failConnect = reject));
      try {
        const first = pool.connect();
        pool.destroy();
        await pool.connect();
        failConnect(new Error('connect failed'));
        await assert.rejects(first, /connect failed/);

        await assertConnectedWithin(pool, 1);
      } finally {
        connect.restore();
      }
    }, {
      ...GLOBAL.SERVERS.OPEN,
      poolOptions: { minimum: 1, maximum: 1 }
    });
  });

  testUtils.testWithClientPool('close rejects and clears the pool when a client is already closed', async pool => {
    let cacheClosed = false;
    pool.clientSideCache!.onPoolClose = () => {
      cacheClosed = true;
    };

    await pool.execute(client => client.destroy());

    await assert.rejects(pool.close(), ClientClosedError);
    assert.equal(pool.totalClients, 0);
    assert.equal(pool.isOpen, false);
    assert.equal(pool.isClosing, false);
    assert.equal(cacheClosed, true);
  }, {
    ...GLOBAL.SERVERS.OPEN,
    poolOptions: {
      minimum: 1,
      maximum: 1,
      clientSideCache: new BasicPooledClientSideCache({})
    }
  });

  testUtils.testWithClientPool('close keeps the client close error when cache cleanup also fails', async pool => {
    pool.clientSideCache!.onPoolClose = () => {
      throw new Error('cache cleanup failed');
    };

    await pool.execute(client => client.destroy());

    await assert.rejects(pool.close(), ClientClosedError);
    assert.equal(pool.totalClients, 0);
    assert.equal(pool.isOpen, false);
  }, {
    ...GLOBAL.SERVERS.OPEN,
    poolOptions: {
      minimum: 1,
      maximum: 1,
      clientSideCache: new BasicPooledClientSideCache({})
    }
  });

  testUtils.testWithClientPool('close waits for the remaining clients after a close rejection', async pool => {
    const clients = await Promise.all([
      pool.execute(async client => client),
      pool.execute(async client => client)
    ]);
    assert.notEqual(clients[0], clients[1]);
    clients[0].destroy();

    let finishClose!: () => void;
    const pendingClose = new Promise<void>(resolve => { finishClose = resolve; });
    const originalClose = clients[1].close.bind(clients[1]);
    clients[1].close = async () => {
      await pendingClose;
      await originalClose();
    };

    let settled = false;
    const closeResult = pool.close().then(
      () => { settled = true; return undefined; },
      error => { settled = true; return error; }
    );

    try {
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(settled, false);
      assert.equal(pool.isClosing, true);
    } finally {
      finishClose();
      await closeResult;
    }

    assert.ok(await closeResult instanceof ClientClosedError);
    assert.equal(clients[1].isOpen, false);
    assert.equal(pool.totalClients, 0);
    assert.equal(pool.isOpen, false);
  }, {
    ...GLOBAL.SERVERS.OPEN,
    poolOptions: { minimum: 2, maximum: 2 }
  });

  for (const failDestroy of [false, true]) {
    testUtils.testWithClientPool(`close destroys failed clients when credential disposal ${failDestroy ? 'always fails' : 'fails once'}`, async pool => {
      const clients = await Promise.all([
        pool.execute(async client => client),
        pool.execute(async client => client)
      ]);
      assert.notEqual(clients[0], clients[1]);

      try {
        await assert.rejects(pool.close(), { message: 'close failed' });
        for (const client of clients) {
          assert.equal(client.isReady, false);
          assert.equal(client.isOpen, false);
        }
        assert.equal(pool.totalClients, 0);
        assert.equal(pool.isOpen, false);
        assert.equal(pool.isClosing, false);
      } finally {
        for (const client of clients) {
          if (!client.isReady) continue;
          try {
            client.destroy();
          } catch {
            // The test provider can throw again after destroy tears down the socket.
          }
        }
      }
    }, {
      ...GLOBAL.SERVERS.OPEN,
      clientOptions: {
        ...GLOBAL.SERVERS.OPEN.clientOptions,
        credentialsProvider: {
          type: 'streaming-credentials-provider',
          subscribe: async () => {
            let disposed = false;
            return [{}, {
              dispose() {
                if (!disposed) {
                  disposed = true;
                  throw new Error('close failed');
                }
                if (failDestroy) throw new Error('destroy failed');
              }
            }];
          },
          onReAuthenticationError: () => {}
        }
      },
      poolOptions: { minimum: 2, maximum: 2 }
    });
  }

  testUtils.testWithClientPool('close shares its outcome with a concurrent caller', async pool => {
    await pool.execute(client => client.destroy());

    const [first, second] = await Promise.allSettled([pool.close(), pool.close()]);

    assert.equal(first.status, 'rejected');
    assert.equal(second.status, 'rejected');
    assert.equal((first as PromiseRejectedResult).reason, (second as PromiseRejectedResult).reason);
    assert.equal(pool.totalClients, 0);
    assert.equal(pool.isOpen, false);
    assert.equal(pool.isClosing, false);
  }, {
    ...GLOBAL.SERVERS.OPEN,
    poolOptions: { minimum: 1, maximum: 1 }
  });

  testUtils.testWithClientPool('close rejects work started from a client close hook', async pool => {
    const client = await pool.execute(client => client);
    const originalClose = client.close.bind(client);
    let reentrantTask!: Promise<unknown>;
    client.close = () => {
      reentrantTask = pool.execute(() => 'reentrant');
      return originalClose();
    };

    await pool.close();
    await assert.rejects(reentrantTask, { message: /closed/i });
  }, {
    ...GLOBAL.SERVERS.OPEN,
    poolOptions: { minimum: 1, maximum: 1 }
  });

  testUtils.testWithClientPool('close keeps the pool closing during cache cleanup', async pool => {
    let reconnect: Promise<unknown> | undefined;
    pool.clientSideCache!.onPoolClose = () => {
      reconnect = pool.connect();
    };

    await pool.close();
    assert.ok(reconnect);
    await reconnect;
    assert.equal(pool.totalClients, 0);
    assert.equal(pool.isOpen, false);
  }, {
    ...GLOBAL.SERVERS.OPEN,
    poolOptions: {
      minimum: 1,
      maximum: 1,
      clientSideCache: new BasicPooledClientSideCache({})
    }
  });

  testUtils.testWithClientPool('close waits for in-flight and queued tasks', async pool => {
    const events: string[] = [];

    // Start a long-running task (will be in-flight)
    const task1Promise = pool.execute(async client => {
      events.push('task1 started');
      await client.set('key1', 'value1');
      await new Promise(resolve => setTimeout(resolve, 100));
      events.push('task1 completed');
      return 'task1';
    });

    // This task will be queued since the pool has only 1 client (minimum: 1, maximum: 1)
    const task2Promise = pool.execute(async client => {
      events.push('task2 started');
      await client.set('key2', 'value2');
      events.push('task2 completed');
      return 'task2';
    });

    // Verify task2 is queued
    assert.equal(pool.tasksQueueLength, 1, 'task2 should be queued');

    // Close while task1 is running and task2 is queued
    await pool.close();
    events.push('close completed');

    // Desired behavior: close() should wait for all tasks to complete
    // - Both in-flight tasks and queued tasks should complete before close() returns
    // - All task promises should be fulfilled (not rejected)
    assert.deepEqual(events, [
      'task1 started',
      'task1 completed',
      'task2 started',
      'task2 completed',
      'close completed'
    ], 'close() should wait for all tasks to complete');

    // Verify both tasks completed successfully
    const [result1, result2] = await Promise.all([task1Promise, task2Promise]);
    assert.equal(result1, 'task1');
    assert.equal(result2, 'task2');
  }, {
    ...GLOBAL.SERVERS.OPEN,
    poolOptions: { minimum: 1, maximum: 1, acquireTimeout: 2000, cleanupDelay: 400  }
  });

  it('close resolves when the last pending connect fails', async () => {
    // Regression: on a failed connect `#create()` removed the client from `#clientsInUse`
    // directly instead of going through `#returnClient()`, the only place that resolves the
    // drain promise. `#clientsInUse` reached 0 without waking `close()`, which hung forever.
    // Nothing listens on port 1 here, so the connect always fails.
    const pool = RedisClientPool.create(
      { socket: { host: '127.0.0.1', port: 1, reconnectStrategy: false } },
      { minimum: 1, maximum: 1, acquireTimeout: 500 }
    );

    const connectPromise = pool.connect();
    assert.equal(pool.clientsInUse, 1, 'a connecting client should count as in use');

    const closePromise = pool.close().then(() => 'closed');
    const hangGuard = new Promise<string>(resolve => {
      setTimeout(resolve, 1000, 'hung').unref();
    });

    await assert.rejects(connectPromise);
    assert.equal(await Promise.race([closePromise, hangGuard]), 'closed');
  });

  it('close rejects the tasks it can no longer serve when the connect fails', async () => {
    // A task queued behind the pending connect is the one thing `close()` is still waiting
    // for. Once that connect fails there is no client left to run it on, so it has to be
    // settled with the connection error rather than left sitting until `acquireTimeout`.
    const acquireTimeout = 200;
    const pool = RedisClientPool.create(
      { socket: { host: '127.0.0.1', port: 1, reconnectStrategy: false } },
      { minimum: 1, maximum: 1, acquireTimeout }
    );

    const connectPromise = pool.connect();
    const connectRejects = assert.rejects(connectPromise);
    const taskRejects = assert.rejects(pool.execute(() => 'never runs'), /ECONNREFUSED/);
    assert.equal(pool.tasksQueueLength, 1, 'the task should be waiting for the connecting client');
    assert.equal(pool.clientsInUse, 1, 'the connecting client should count as in use');

    const closePromise = pool.close().then(() => 'closed');
    const hangGuard = new Promise<string>(resolve => {
      setTimeout(resolve, 1000, 'hung').unref();
    });

    await connectRejects;
    await taskRejects;
    assert.equal(await Promise.race([closePromise, hangGuard]), 'closed');
    assert.equal(pool.tasksQueueLength, 0);

    // The task's acquire timer has to be cleared along with it, otherwise it fires on a node
    // that is already out of the queue and `remove()` throws where nobody can catch it.
    await new Promise(resolve => setTimeout(resolve, acquireTimeout + 50));
  });

  testUtils.testWithClientPool('execute rejects when pool is closing', async pool => {
    // Start a long-running task to keep the pool busy during close
    const task1Promise = pool.execute(async _client => {
      await new Promise(resolve => setTimeout(resolve, 100));
      return 'task1';
    });

    // Start closing (will wait for task1 to complete)
    const closePromise = pool.close();

    // Try to execute a new command while closing
    await assert.rejects(
      pool.execute(client => client.ping()),
      { message: /closed/i },
      'execute() should reject when pool is closing'
    );

    // sendCommand should also reject
    await assert.rejects(
      pool.sendCommand(['PING']),
      { message: /closed/i },
      'sendCommand() should reject when pool is closing'
    );

    // ping() should also reject
    await assert.rejects(
      pool.ping(),
      { message: /closed/i },
      'ping() should reject when pool is closing'
    );

    // multi() should also reject when executed
    await assert.rejects(
      pool.multi().ping().exec(),
      { message: /closed/i },
      'multi().exec() should reject when pool is closing'
    );

    await closePromise;
    await task1Promise;
  }, GLOBAL.SERVERS.OPEN);

  testUtils.testWithClientPool('execute rejects when pool is closed', async pool => {
    await pool.close();

    // Try to execute after pool is closed
    await assert.rejects(
      pool.execute(client => client.ping()),
      { message: /closed/i },
      'execute() should reject when pool is closed'
    );

    // sendCommand should also reject
    await assert.rejects(
      pool.sendCommand(['PING']),
      { message: /closed/i },
      'sendCommand() should reject when pool is closed'
    );

    // ping() should also reject
    await assert.rejects(
      pool.ping(),
      { message: /closed/i },
      'ping() should reject when pool is closed'
    );

    // multi() should also reject when executed
    await assert.rejects(
      pool.multi().ping().exec(),
      { message: /closed/i },
      'multi().exec() should reject when pool is closed'
    );
  }, GLOBAL.SERVERS.OPEN);

  testUtils.testWithClientPool('execute rejects when pool is destroyed', async pool => {
    pool.destroy();

    // Try to execute after pool is destroyed
    await assert.rejects(
      pool.execute(client => client.ping()),
      { message: /closed/i },
      'execute() should reject when pool is destroyed'
    );

    // sendCommand should also reject
    await assert.rejects(
      pool.sendCommand(['PING']),
      { message: /closed/i },
      'sendCommand() should reject when pool is destroyed'
    );

    // ping() should also reject
    await assert.rejects(
      pool.ping(),
      { message: /closed/i },
      'ping() should reject when pool is destroyed'
    );

    // multi() should also reject when executed
    await assert.rejects(
      pool.multi().ping().exec(),
      { message: /closed/i },
      'multi().exec() should reject when pool is destroyed'
    );
  }, GLOBAL.SERVERS.OPEN);

  testUtils.testWithClientPool(
    'proper error propagation in sequential operations',
    async (pool) => {
      let hasUnhandledRejection = false;

      process.once('unhandledRejection', () => {
        hasUnhandledRejection = true;
      });

      const groupName = 'test-group';
      const streamName = 'test-stream';

      // First attempt - should succeed
      await pool.xGroupCreate(streamName, groupName, '0', {
        MKSTREAM: true,
      });

      // Subsequent attempts - should all throw BUSYGROUP errors and be handled properly
      for (let i = 0; i < 3; i++) {
        await assert.rejects(
          pool.xGroupCreate(streamName, groupName, '0', {
            MKSTREAM: true,
          })
        );
      }

      assert.equal(hasUnhandledRejection, false);
    },
    GLOBAL.SERVERS.OPEN
  );

  testUtils.testWithClientPool(
    'rejects with TimeoutError when acquireTimeout expires',
    async (pool) => {
      const longRunningTask = pool.execute(async () => {
        await new Promise((resolve) => setTimeout(resolve, 200));
      });

      await assert.rejects(
        pool.execute(async () => {}),
        (err: unknown) => {
          assert(err instanceof TimeoutError);
          assert.equal(err.message, 'Timeout waiting for a client after 50ms');
          return true;
        }
      );

      await longRunningTask;
    },
    {
      ...GLOBAL.SERVERS.OPEN,
      poolOptions: { minimum: 1, maximum: 1, acquireTimeout: 50 },
    }
  );

  testUtils.testWithClientPool(
    'uses the default minimum, maximum and cleanupDelay when they are undefined',
    async pool => {
      assert.equal(pool.totalClients, 1);

      // The inner task needs a second client, because the outer one holds the first.
      await pool.execute(() => pool.execute(client => client.ping()));

      await new Promise(resolve => setTimeout(resolve, 50));
      assert.equal(pool.totalClients, 2);
    },
    {
      ...GLOBAL.SERVERS.OPEN,
      poolOptions: { minimum: undefined, maximum: undefined, acquireTimeout: 500, cleanupDelay: undefined }
    }
  );

  testUtils.testWithClientPool(
    'uses the default acquireTimeout when it is undefined',
    async pool => {
      const clock = useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      let release!: () => void;
      const holder = pool.execute(() => new Promise<void>(resolve => { release = resolve; }));
      const waiter = assert.rejects(pool.execute(async () => {}), TimeoutError);

      clock.tick(3000);
      clock.restore();
      release();
      await Promise.all([waiter, holder]);
    },
    {
      ...GLOBAL.SERVERS.OPEN,
      poolOptions: { minimum: 1, maximum: 1, acquireTimeout: undefined }
    }
  );

  it('scale-up connect failure rejects the waiting task with the real error, not TimeoutError, and never goes unhandled', async () => {
    // Regression for #3397: execute() fires a fire-and-forget #create() to scale
    // the pool up. When that connect fails, the rejection used to go unhandled and
    // the waiting task was left to hit acquireTimeout (masking the real error) or
    // hang forever when acquireTimeout is 0. The failure must now be routed to the
    // waiting task with the real connect error.
    let unhandled: unknown;
    const onUnhandled = (err: unknown) => { unhandled = err; };
    process.on('unhandledRejection', onUnhandled);

    // minimum: 0 opens the pool with no clients (no server needed); the first
    // task then triggers a scale-up connect against a dead address, which fails
    // fast because reconnectStrategy is disabled. acquireTimeout: 0 means no
    // timer is armed, so an unfixed pool would hang here rather than time out.
    const pool = RedisClientPool.create(
      {
        socket: { host: '127.0.0.1', port: 1, reconnectStrategy: false, connectTimeout: 100 }
      },
      { minimum: 0, maximum: 1, acquireTimeout: 0 }
    );
    pool.on('error', () => {}); // swallow re-emitted client connect errors

    try {
      await pool.connect();

      await assert.rejects(
        pool.execute(async () => { /* never runs */ }),
        (err: unknown) => {
          assert(!(err instanceof TimeoutError), 'must surface the real connect error, not TimeoutError');
          return true;
        }
      );

      // Let any stray unhandled rejection surface before asserting.
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(unhandled, undefined, 'scale-up connect failure must not go unhandled');
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
      await pool.close().catch(() => {});
    }
  });

  testUtils.testWithClientPool('a synchronous throw from one task does not strand another waiter', async pool => {
    // #3401 review (finding 2): on the scale-up path #create() runs the queued
    // callback after a successful connect. A synchronous throw there used to
    // escape into execute()'s scale-up .catch, which rejected an unrelated
    // waiter and left the throwing task's neighbour stranded. The throw must
    // settle its own task and the client must be returned so the next queued
    // task is served.
    const throwing = pool.execute(() => { throw new Error('boom'); });
    const normal = pool.execute(client => client.sendCommand(['PING']));

    await assert.rejects(throwing, /boom/);
    // Would hang (then TimeoutError) before the fix — must be served instead.
    assert.equal(await normal, 'PONG');
  }, {
    ...GLOBAL.SERVERS.OPEN,
    poolOptions: { minimum: 0, maximum: 1, acquireTimeout: 1000 }
  });

  describe('a member whose reconnect strategy gave up', () => {
    // Regression: the pool kept handing out a member closed for good by its reconnect
    // strategy, so every task on it failed with ClientClosedError until the pool was recreated.
    const options = {
      ...GLOBAL.SERVERS.OPEN,
      clientOptions: {
        ...GLOBAL.SERVERS.OPEN.clientOptions,
        socket: { reconnectStrategy: false as const }
      },
      poolOptions: { minimum: 1, maximum: 1 }
    };

    async function killConnection(member: RedisClientType<{}, {}, {}, 3>) {
      const duplicate = await member.duplicate().connect();
      try {
        await Promise.all([
          once(member, 'terminated'),
          duplicate.clientKill({
            filter: 'ID',
            id: await member.clientId()
          })
        ]);
      } finally {
        duplicate.destroy();
      }
    }

    testUtils.testWithClientPool('is replaced when it was idle', async pool => {
      pool.on('error', () => {});
      const member = await pool.execute(async client => client);
      const destroy = spy(member, 'destroy');
      await killConnection(member);

      assert.equal(await pool.ping(), 'PONG');
      assert.ok(destroy.calledOnce);
      const replacement = await pool.execute(async client => client);
      assert.equal(await pool.execute(async client => client), replacement);
    }, options);

    testUtils.testWithClientPool('is replaced for the tasks queued behind it', async pool => {
      pool.on('error', () => {});
      const member = await pool.execute(async client => client);
      const destroy = spy(member, 'destroy');
      const killed = pool.execute(killConnection);
      const queued = pool.execute(client => client.ping());
      await killed;

      assert.equal(await queued, 'PONG');
      assert.ok(destroy.calledOnce);
      assert.equal(pool.totalClients, 1);
    }, options);

    testUtils.testWithClientPool('rejects the tasks queued behind it when no replacement connects', async pool => {
      pool.on('error', () => {});
      let connect: SinonStub | undefined;
      try {
        const killed = pool.execute(async client => {
          await killConnection(client);
          connect = stub(RedisClient.prototype, 'connect').rejects(new Error('connect failed'));
        });
        const queued = pool.execute(client => client.ping());
        await killed;

        await assert.rejects(queued, /connect failed/);
      } finally {
        connect?.restore();
      }
    }, options);

    testUtils.testWithClientPool('does not make close() reject', async pool => {
      pool.on('error', () => {});
      const member = await pool.execute(async client => client);
      const destroy = spy(member, 'destroy');
      await killConnection(member);

      await pool.close();
      assert.ok(destroy.calledOnce);
      assert.equal(pool.totalClients, 0);
    }, options);

    testUtils.testWithClientPool('does not stall close() when it was in use', async pool => {
      pool.on('error', () => {});
      let closing!: Promise<void>;
      await pool.execute(async client => {
        await killConnection(client);
        closing = pool.close();
      });

      await closing;
      assert.equal(pool.totalClients, 0);
    }, options);

    testUtils.testWithClientPool('is not replaced once the pool is destroyed', async pool => {
      pool.on('error', () => {});
      const killed = pool.execute(async client => {
        await killConnection(client);
        pool.destroy();
      });
      const queued = pool.execute(client => client.ping());
      await killed;

      await assert.rejects(queued, ClientClosedError);
      assert.equal(pool.totalClients, 0);
    }, options);
  });

  describe('_rejectQueued', () => {
    // A minimal RESP2 server: +OK to every command, recording each command's
    // text so a test can tell whether a write ever reached it. Commands that
    // mention `held` get no reply until `release()`. After `dropOne()` it
    // refuses new connections, so the dropped client stays down.
    async function startFakeServer(port = 0) {
      const sockets = new Set<Socket>();
      const seen: Array<string> = [];
      const held: Array<Socket> = [];
      let holding = true;
      let refusing = false;
      const server = createServer(socket => {
        if (refusing) return socket.destroy();
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => {});
        socket.on('data', chunk => {
          for (const command of chunk.toString().split('*').filter(part => /^\d+\r\n\$/.test(part))) {
            seen.push(command);
            if (holding && command.includes('held')) held.push(socket);
            else socket.write('+OK\r\n');
          }
        });
      });
      server.listen(port, '127.0.0.1');
      await once(server, 'listening');
      return {
        port: (server.address() as AddressInfo).port,
        seen,
        dropOne() {
          refusing = true;
          sockets.values().next().value?.destroy();
        },
        release() {
          holding = false;
          for (const socket of held.splice(0)) socket.write('+OK\r\n');
        },
        async close() {
          for (const socket of sockets) socket.destroy();
          if (!server.listening) return;
          server.close();
          await once(server, 'close');
        }
      };
    }

    it('rejects unsent commands and waiting tasks on a pool with no ready client, so none replays on reconnect', async () => {
      let server = await startFakeServer();
      const { port } = server;
      const pool = RedisClientPool.create(
        { RESP: 2, socket: { host: '127.0.0.1', port, reconnectStrategy: () => 100 } },
        { minimum: 2, maximum: 2, acquireTimeout: 0 }
      );
      pool.on('error', () => {});
      try {
        await pool.connect();
        await server.close();
        // let both clients see the drop, so the writes queue instead of going out
        await new Promise(resolve => setTimeout(resolve, 50));

        // two writes sit unsent in the in-use clients' offline queues, the
        // third waits in the pool's task queue (acquireTimeout 0: forever)
        const writes = ['stale1', 'stale2', 'stale3'].map(key => pool.sendCommand(['SET', key, 'v']));
        assert.equal(pool.clientsInUse, 2);
        assert.equal(pool.tasksQueueLength, 1);

        const abandoned = new Error('abandoned');
        pool._rejectQueued(abandoned);
        for (const write of writes) {
          await assert.rejects(write, err => err === abandoned);
        }
        assert.equal(pool.tasksQueueLength, 0);

        server = await startFakeServer(port);
        // give the reconnects (100ms strategy) and any replay time to land
        await new Promise(resolve => setTimeout(resolve, 500));
        assert.equal(server.seen.filter(command => command.includes('stale')).length, 0);
      } finally {
        pool.destroy();
        await server.close();
      }
    });

    it('keeps a flushed client from taking a waiting task on a partly ready pool', async () => {
      const server = await startFakeServer();
      const pool = RedisClientPool.create(
        { RESP: 2, socket: { host: '127.0.0.1', port: server.port, reconnectStrategy: () => 1000 } },
        { minimum: 2, maximum: 2, acquireTimeout: 0 }
      );
      pool.on('error', () => {});
      try {
        await pool.connect();
        server.dropOne();
        await new Promise(resolve => setTimeout(resolve, 50));

        // the ready client is busy with a held command, the down client holds
        // an unsent write, and a third task waits for a client
        const busy = [0, 1].map(() => pool.execute(client =>
          client.sendCommand(['SET', client.isReady ? 'held' : 'stale', 'v'])
        ));
        let servedByReady: boolean | undefined;
        const waiting = pool.execute(client => {
          servedByReady = client.isReady;
          return client.sendCommand(['SET', 'fresh', 'v']);
        });
        assert.equal(pool.tasksQueueLength, 1);

        const abandoned = new Error('abandoned');
        pool._rejectQueued(abandoned);
        await assert.rejects(Promise.race(busy), err => err === abandoned);
        // the flushed client went idle instead of taking the waiting task
        assert.equal(pool.tasksQueueLength, 1);

        server.release();
        assert.equal(await waiting, 'OK');
        assert.equal(servedByReady, true);
      } finally {
        pool.destroy();
        await server.close();
      }
    });

    it('leaves a ready pool alone', async () => {
      const server = await startFakeServer();
      const pool = RedisClientPool.create(
        { RESP: 2, socket: { host: '127.0.0.1', port: server.port } },
        { minimum: 1, maximum: 1, acquireTimeout: 0 }
      );
      try {
        await pool.connect();
        const write = pool.sendCommand(['SET', 'fresh', 'v']);
        pool._rejectQueued(new Error('abandoned'));
        assert.equal(await write, 'OK');
      } finally {
        pool.destroy();
        await server.close();
      }
    });
  });
});
