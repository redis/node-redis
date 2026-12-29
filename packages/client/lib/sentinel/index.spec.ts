import { strict as assert } from 'node:assert';
import { setTimeout } from 'node:timers/promises';
import testUtils, { GLOBAL, MATH_FUNCTION, blockSetImmediate } from '../test-utils';
import { RESP_TYPES } from '../RESP/decoder';
import { AbortError, ScanIteratorInterruptedError, TimeoutError, WatchError } from "../errors";
import { RedisSentinelConfig, SentinelFramework } from "./test-util";
import { RedisSentinelEvent, RedisSentinelType, RedisSentinelClientType, RedisNode } from "./types";
import RedisSentinel, { RedisSentinelClient, RedisSentinelInternal } from "./index";
import { mergeSentinelNodes } from "./utils";
import { RedisArgument, RedisModules, RedisFunctions, RedisScripts, RespVersions, TypeMapping } from '../RESP/types';
import { promisify } from 'node:util';
import { exec } from 'node:child_process';
import { BasicPooledClientSideCache } from '../client/cache'
import { EventEmitter, once } from 'node:events'
import { spy } from 'sinon';
const execAsync = promisify(exec);

describe('RedisSentinel', () => {
  it('builds RedisSentinelClient.factory once per RedisSentinel instance across use() and acquire()', async () => {
    const factorySpy = spy(RedisSentinelClient, 'factory');
    const origGetLease = RedisSentinelInternal.prototype.getClientLease;
    const origReleaseLease = RedisSentinelInternal.prototype.releaseClientLease;
    RedisSentinelInternal.prototype.getClientLease = async () => ({ id: 1 });
    RedisSentinelInternal.prototype.releaseClientLease = () => undefined;

    try {
      const sentinel = RedisSentinel.create({
        name: 'mymaster',
        sentinelRootNodes: [{ host: 'localhost', port: 26379 }]
      });
      assert.equal(factorySpy.callCount, 1);

      await sentinel.use(async () => {});
      await sentinel.use(async () => {});
      const lease = await sentinel.acquire();
      await lease.release();

      assert.equal(factorySpy.callCount, 1);
    } finally {
      factorySpy.restore();
      RedisSentinelInternal.prototype.getClientLease = origGetLease;
      RedisSentinelInternal.prototype.releaseClientLease = origReleaseLease;
    }
  });

  it('scanIterator watches for a master change without a listener on the emitter callers use', async () => {
    // a caller's removeAllListeners() must not hide a master change from the iteration
    const sentinel = RedisSentinel.create({
      name: 'mymaster',
      sentinelRootNodes: [{ host: '127.0.0.1', port: 1 }]
    });
    const iterator = sentinel.scanIterator();
    const firstPage = iterator.next();

    assert.equal(sentinel.listenerCount('topology-change'), 0);
    assert.deepEqual(sentinel.eventNames(), []);

    await assert.rejects(firstPage);
    assert.deepEqual(sentinel.eventNames(), []);
  });

  describe('default commandOptions', () => {
    it('applies the 5s default timeout when no commandOptions are passed', () => {
      const sentinel = RedisSentinel.create({
        name: 'mymaster',
        sentinelRootNodes: [{ host: 'localhost', port: 26379 }]
      });
      assert.equal(sentinel.commandOptions?.timeout, 5000);
    });

    it('merges the default timeout with a partial commandOptions override', () => {
      const sentinel = RedisSentinel.create({
        name: 'mymaster',
        sentinelRootNodes: [{ host: 'localhost', port: 26379 }],
        commandOptions: { asap: true }
      });
      assert.equal(sentinel.commandOptions?.timeout, 5000);
      assert.equal(sentinel.commandOptions?.asap, true);
    });

    it('allows opting out of the default timeout with `timeout: undefined`', () => {
      const sentinel = RedisSentinel.create({
        name: 'mymaster',
        sentinelRootNodes: [{ host: 'localhost', port: 26379 }],
        commandOptions: { timeout: undefined }
      });
      assert.equal(sentinel.commandOptions?.timeout, undefined);
    });
  });

  it('exposes top-level commandOptions via the commandOptions getter', () => {
    // Regression: commandOptions used to be settable on both top-level and
    // `nodeClientOptions`/`sentinelClientOptions`; the nested location was
    // silently ignored at dispatch time. Top-level is now the only place.
    const typeMapping = {};
    const sentinel = RedisSentinel.create({
      name: 'mymaster',
      sentinelRootNodes: [{ host: 'localhost', port: 26379 }],
      commandOptions: { typeMapping }
    });
    assert.equal(sentinel.commandOptions?.typeMapping, typeMapping);
  });

  it('withTypeMapping does not mutate the source sentinel commandOptions', () => {
    // Regression: `_commandOptionsProxy` used to assign to `proxy._self.#commandOptions`,
    // which (because `_self` resolves to the original sentinel) corrupted shared state —
    // the original instance and every other proxy observed the typeMapping change.
    const initialTypeMapping = { [RESP_TYPES.SIMPLE_STRING]: Buffer };
    const sentinel = RedisSentinel.create({
      name: 'mymaster',
      sentinelRootNodes: [{ host: 'localhost', port: 26379 }],
      commandOptions: { typeMapping: initialTypeMapping }
    });
    sentinel.withTypeMapping({ [RESP_TYPES.SIMPLE_STRING]: String });
    assert.equal(sentinel.commandOptions?.typeMapping, initialTypeMapping);
  });

  it('withCommandOptions proxy overrides reach the commandOptions getter', () => {
    // Regression: `withCommandOptions(...)` returned a proxy with an own
    // `_commandOptions` property, but the getter and every dispatch path read
    // only the constructor-set `#commandOptions`, so the override was a no-op.
    const baseTypeMapping = {};
    const overrideTimeout = 12345;
    const sentinel = RedisSentinel.create({
      name: 'mymaster',
      sentinelRootNodes: [{ host: 'localhost', port: 26379 }],
      commandOptions: { typeMapping: baseTypeMapping }
    });
    const proxy = sentinel.withCommandOptions({ timeout: overrideTimeout });
    assert.equal(proxy.commandOptions?.typeMapping, baseTypeMapping);
    assert.equal(proxy.commandOptions?.timeout, overrideTimeout);
  });

  it('chained withCommandOptions(...).withTypeMapping(...) preserves earlier overrides', () => {
    // Regression: `_commandOptionsProxy` used to layer over `this._self.#commandOptions`
    // (the constructor base) instead of `this.commandOptions` (the effective options),
    // so any prior `withCommandOptions` override was silently dropped on the second call.
    const sentinel = RedisSentinel.create({
      name: 'mymaster',
      sentinelRootNodes: [{ host: 'localhost', port: 26379 }]
    });
    const overrideTypeMapping = { [RESP_TYPES.SIMPLE_STRING]: Buffer };
    const proxy = sentinel
      .withCommandOptions({ asap: true })
      .withTypeMapping(overrideTypeMapping);
    assert.equal(proxy.commandOptions?.asap, true);
    assert.equal(proxy.commandOptions?.typeMapping, overrideTypeMapping);
  });

  it('chained withTypeMapping(...).withTypeMapping(...) keeps the latest override', () => {
    // Sanity: `_commandOptionsProxy` builds from the prior effective options, so a
    // later `withTypeMapping` should still win for the same key.
    const initial = { [RESP_TYPES.SIMPLE_STRING]: Buffer };
    const sentinel = RedisSentinel.create({
      name: 'mymaster',
      sentinelRootNodes: [{ host: 'localhost', port: 26379 }],
      commandOptions: { typeMapping: initial }
    });
    const second = { [RESP_TYPES.SIMPLE_STRING]: String };
    const proxy = sentinel
      .withTypeMapping({ [RESP_TYPES.SIMPLE_STRING]: Buffer })
      .withTypeMapping(second);
    assert.equal(proxy.commandOptions?.typeMapping, second);
  });

  it('duplicate() on a withCommandOptions proxy carries the override into the new sentinel', () => {
    // Regression: `duplicate()` used to read `this._self.#commandOptions` directly,
    // so any proxy override created via `withCommandOptions(...)` was dropped.
    const overrideTimeout = 99999;
    const sentinel = RedisSentinel.create({
      name: 'mymaster',
      sentinelRootNodes: [{ host: 'localhost', port: 26379 }]
    });
    const proxy = sentinel.withCommandOptions({ timeout: overrideTimeout });
    const duplicated = proxy.duplicate();
    assert.equal(duplicated.commandOptions?.timeout, overrideTimeout);
  });

  describe('mergeSentinelNodes (issue #3237)', () => {
    // Regression: transform() used to replace sentinelRootNodes with the
    // discovered list alone, dropping hostname-based seeds. After a full outage
    // where sentinels restart with new IPs, the client then had no resolvable
    // address left to reconnect to. mergeSentinelNodes keeps the configured
    // hostname seeds available alongside discovered nodes.

    it('keeps hostname seeds when sentinel reports only new IPs', () => {
      const seeds = [
        { host: 'redis-sentinel-0.svc.local', port: 26379 },
        { host: 'redis-sentinel-1.svc.local', port: 26380 },
      ];
      const discovered = [
        { host: '10.0.0.1', port: 26379 },
        { host: '10.0.0.2', port: 26380 },
      ];

      const merged = mergeSentinelNodes(seeds, discovered);

      assert.deepEqual(merged, [...seeds, ...discovered]);
    });

    it('places seeds first, then appends discovered nodes', () => {
      const seeds = [{ host: 'seed.local', port: 26379 }];
      const discovered = [
        { host: '10.0.0.1', port: 26379 },
        { host: '10.0.0.2', port: 26380 },
      ];

      const merged = mergeSentinelNodes(seeds, discovered);

      assert.equal(merged[0].host, 'seed.local');
      assert.deepEqual(merged.slice(1), discovered);
    });

    it('dedupes by host:port across seeds and discovered nodes', () => {
      const seeds = [{ host: '10.0.0.1', port: 26379 }];
      const discovered = [
        { host: '10.0.0.1', port: 26379 }, // duplicate of seed
        { host: '10.0.0.2', port: 26380 },
      ];

      const merged = mergeSentinelNodes(seeds, discovered);

      assert.equal(merged.length, 2);
      assert.deepEqual(merged, [
        { host: '10.0.0.1', port: 26379 },
        { host: '10.0.0.2', port: 26380 },
      ]);
    });

    it('treats same host with different ports as distinct nodes', () => {
      const seeds = [{ host: '10.0.0.1', port: 26379 }];
      const discovered = [{ host: '10.0.0.1', port: 26380 }];

      const merged = mergeSentinelNodes(seeds, discovered);

      assert.equal(merged.length, 2);
    });

    it('returns just the seeds when nothing is discovered', () => {
      const seeds = [
        { host: 'seed-0.local', port: 26379 },
        { host: 'seed-1.local', port: 26380 },
      ];

      assert.deepEqual(mergeSentinelNodes(seeds, []), seeds);
    });
  });

  it('should not have HOTKEYS commands (requires session affinity)', () => {
    // HOTKEYS commands require session affinity and are only available on standalone clients
    const sentinel = RedisSentinel.create({
      name: 'mymaster',
      sentinelRootNodes: [{ host: 'localhost', port: 26379 }]
    });
    assert.equal((sentinel as unknown as Record<string, unknown>).hotkeysStart, undefined);
    assert.equal((sentinel as unknown as Record<string, unknown>).hotkeysStop, undefined);
    assert.equal((sentinel as unknown as Record<string, unknown>).hotkeysGet, undefined);
    assert.equal((sentinel as unknown as Record<string, unknown>).hotkeysReset, undefined);
    assert.equal((sentinel as unknown as Record<string, unknown>).HOTKEYS_START, undefined);
    assert.equal((sentinel as unknown as Record<string, unknown>).HOTKEYS_STOP, undefined);
    assert.equal((sentinel as unknown as Record<string, unknown>).HOTKEYS_GET, undefined);
    assert.equal((sentinel as unknown as Record<string, unknown>).HOTKEYS_RESET, undefined);
  });

  describe('initialization', () => {
    describe('clientSideCache validation', () => {
      const clientSideCacheConfig = { ttl: 0, maxEntries: 0 };
      const options = {
        name: 'mymaster',
        sentinelRootNodes: [
          { host: 'localhost', port: 26379 }
        ]
      };

      it('should throw error when clientSideCache is enabled with RESP 2', () => {
        assert.throws(
          () => RedisSentinel.create({
            ...options,
            clientSideCache: clientSideCacheConfig,
            RESP: 2 as const,
          }),
          new Error('Client Side Caching is only supported with RESP3')
        );
      });

      it('should not throw when clientSideCache is enabled with RESP undefined', () => {
        assert.doesNotThrow(() =>
          RedisSentinel.create({
            ...options,
            clientSideCache: clientSideCacheConfig,
          })
        );
      });

      it('should not throw when clientSideCache is enabled with RESP 3', () => {
        assert.doesNotThrow(() =>
          RedisSentinel.create({
            ...options,
            clientSideCache: clientSideCacheConfig,
            RESP: 3 as const,
          })
        );
      });

      testUtils.testWithClientSentinel('should successfully connect to sentinel', async () => {
      }, {
        ...GLOBAL.SENTINEL.OPEN,
        sentinelOptions: {
          RESP: 3,
          clientSideCache: { ttl: 0, maxEntries: 0, evictPolicy: 'LRU'},
        },
      })

      testUtils.testWithClientSentinel('should use the client-side cache with a type mapping', async sentinel => {
        await sentinel.set('key', 'value');

        for (let i = 0; i < 2; i++) {
          const value = await sentinel.get('key');
          assert.ok(Buffer.isBuffer(value), `get, call ${i + 1}`);
          assert.equal(value.toString(), 'value');
        }

        // The second get is served from the cache, as in a cluster
        // (https://github.com/redis/node-redis/issues/3549)
        const stats = sentinel.clientSideCache!.stats();
        assert.equal(stats.missCount, 1, 'Cache Misses');
        assert.equal(stats.hitCount, 1, 'Cache Hits');
      }, {
        ...GLOBAL.SENTINEL.OPEN,
        sentinelOptions: {
          RESP: 3,
          clientSideCache: { ttl: 0, maxEntries: 0 },
          commandOptions: { typeMapping: { [RESP_TYPES.BLOB_STRING]: Buffer } }
        }
      })

    });

    describe('nodeAddressMap', () => {
      testUtils.testWithClientSentinel('should apply object mapping', async sentinel => {
        await sentinel.set('key', 'value');
        assert.equal(await sentinel.get('key'), 'value');
      }, {
        ...GLOBAL.SENTINEL.OPEN,
        sentinelOptions: {
          nodeAddressMap: {
            '127.0.0.1:6379': { host: '127.0.0.1', port: 6379 }
          }
        }
      });

      testUtils.testWithClientSentinel('should apply function mapping', async sentinel => {
        await sentinel.set('key', 'value');
        assert.equal(await sentinel.get('key'), 'value');
      }, {
        ...GLOBAL.SENTINEL.OPEN,
        sentinelOptions: {
          nodeAddressMap: (address: string) => {
            const [host, port] = address.split(':');
            return { host, port: Number(port) };
          }
        }
      });

      testUtils.testWithClientSentinel('should fall back to original address when function returns undefined', async sentinel => {
        await sentinel.set('key', 'value');
        assert.equal(await sentinel.get('key'), 'value');
      }, {
        ...GLOBAL.SENTINEL.OPEN,
        sentinelOptions: {
          nodeAddressMap: () => undefined
        }
      });

      testUtils.testWithClientSentinel('should not report a topology change when a mapped address is rescanned', async sentinel => {
        // Regression: the rescan compared the addresses the sentinel reports with the mapped addresses of
        // the open clients, so every scan saw a new master, sentinel and replicas and reconnected them all.
        const events: Array<RedisSentinelEvent> = [];
        sentinel.on('topology-change', (event: RedisSentinelEvent) => events.push(event));
        await setTimeout(1500);
        assert.deepEqual(events, []);
      }, {
        ...GLOBAL.SENTINEL.OPEN,
        replicaPoolSize: 1,
        sentinelOptions: {
          scanInterval: 250,
          nodeAddressMap: (address: string) => ({
            host: 'localhost',
            port: Number(address.split(':')[1])
          })
        }
      });

      it('should compare the mapped addresses and open replicas at the reported address', () => {
        const internal = new RedisSentinelInternal<{}, {}, {}, 2, {}>({
          name: 'mymaster',
          sentinelRootNodes: [{ host: '10.0.0.3', port: 26379 }],
          nodeAddressMap: (address: string) => {
            const [host, port] = address.split(':');
            return { host: `external-${host}`, port: Number(port) };
          }
        }, 'test');

        const analyzed = internal.analyze({
          sentinelConnected: { host: '10.0.0.3', port: 26379 },
          sentinelData: [],
          masterData: { ip: '10.0.0.1', port: '6379', flags: 'master', 'config-epoch': '0' },
          replicaData: [{ ip: '10.0.0.2', port: '6379', flags: 'slave' }],
          currentMaster: { host: 'external-10.0.0.1', port: 6379 },
          currentReplicas: new Map([[{ host: 'external-10.0.0.2', port: 6379 }, 1]]),
          currentSentinel: { host: 'external-10.0.0.3', port: 26379 },
          replicaPoolSize: 2,
          useReplicas: true
        });

        assert.equal(analyzed.masterToOpen, undefined);
        assert.equal(analyzed.sentinelToOpen, undefined);
        assert.deepEqual(analyzed.replicasToClose, []);
        assert.deepEqual([...analyzed.replicasToOpen], [[{ host: '10.0.0.2', port: 6379 }, 1]]);
      });
    });
  });
});

[GLOBAL.SENTINEL.OPEN, GLOBAL.SENTINEL.PASSWORD].forEach(testOptions => {
  const passIndex = testOptions.serverArguments.indexOf('--requirepass')+1;
  let password: string | undefined = undefined;
  if (passIndex != 0) {
    password = testOptions.serverArguments[passIndex];
  }

  describe(`test with password - ${password}`, () => {
    testUtils.testWithClientSentinel('client should be authenticated', async sentinel => {
      await assert.doesNotReject(sentinel.set('x', 1));
    }, testOptions);

    testUtils.testWithClientSentinel('try to connect multiple times', async sentinel => {
      await assert.rejects(sentinel.connect());
    }, testOptions);

    testUtils.testWithClientSentinel('multi sendCommand', async sentinel => {
      assert.deepEqual(
        await sentinel.multi()
          .sendCommand(['SET', 'x', '1'])
          .sendCommand(['GET', 'x'])
          .exec(),
        ['OK', '1']
      );
    }, testOptions);

    testUtils.testWithClientSentinel('per-call timeout reaches queued batches', async sentinel => {
      const withTimeout = sentinel.withCommandOptions({ timeout: 5 });
      const start = Date.now();
      await blockSetImmediate(async () => {
        await assert.rejects(withTimeout.multi().ping().exec(), TimeoutError);
        await assert.rejects(withTimeout.multi().ping().execAsPipeline(), TimeoutError);
      });
      assert.ok(Date.now() - start < 1000, 'the node client default timeout was used');
    }, testOptions);

    testUtils.testWithClientSentinel('abortSignal reaches queued batches', async sentinel => {
      await blockSetImmediate(async () => {
        await assert.rejects(sentinel.withCommandOptions({ abortSignal: AbortSignal.timeout(5) }).multi().ping().exec(), AbortError);
        await assert.rejects(sentinel.withCommandOptions({ abortSignal: AbortSignal.timeout(5) }).multi().ping().execAsPipeline(), AbortError);
      });
      assert.equal(await sentinel.ping(), 'PONG');
    }, testOptions);

    testUtils.testWithClientSentinel('withTypeMapping reaches queued batches', async sentinel => {
      const value = Buffer.from([0x89, 0x50, 0xff, 0xfe, 0x00, 0x01]);
      await sentinel.set('x', value);
      const typed = sentinel.withTypeMapping({
        [RESP_TYPES.BLOB_STRING]: Buffer
      });
      assert.deepEqual(await typed.multi().get('x').execAsPipeline(), [value]);
      assert.deepEqual(await typed.multi().get('x').exec(), [value]);
    }, testOptions);

    testUtils.testWithClientSentinel('per-call timeout reaches batches on a leased client', async sentinel => {
      await sentinel.use(async client => {
        const withTimeout = client.withCommandOptions({ timeout: 5 });
        const start = Date.now();
        await blockSetImmediate(async () => {
          await assert.rejects(withTimeout.multi().ping().exec(), TimeoutError);
          await assert.rejects(withTimeout.multi().ping().execAsPipeline(), TimeoutError);
        });
        assert.ok(Date.now() - start < 1000, 'the node client default timeout was used');
      });
    }, testOptions);


    testUtils.testWithClientSentinel('should respect type mapping', async sentinel => {
      const typeMapped = sentinel.withTypeMapping({
        [RESP_TYPES.SIMPLE_STRING]: Buffer
      });

      const resp = await typeMapped.ping();
      assert.deepEqual(resp, Buffer.from('PONG'));
    }, testOptions);

    testUtils.testWithClientSentinel('withTypeMapping override flows through use() to the leased client', async sentinel => {
      // Regression: `use()` used to pass `this._self.#commandOptions` (constructor base)
      // to `RedisSentinelClient.create`, so any `withTypeMapping`/`withCommandOptions`
      // proxy override was dropped before the leased client ever saw it.
      const typeMapped = sentinel.withTypeMapping({
        [RESP_TYPES.SIMPLE_STRING]: Buffer
      });

      await typeMapped.use(async client => {
        const resp = await client.ping();
        assert.deepEqual(resp, Buffer.from('PONG'));
      });
    }, testOptions);

    testUtils.testWithClientSentinel('withTypeMapping override flows through acquire() to the leased client', async sentinel => {
      // Regression: same as above, but for `acquire()` which returns the leased
      // client to the caller instead of passing it to a callback.
      const typeMapped = sentinel.withTypeMapping({
        [RESP_TYPES.SIMPLE_STRING]: Buffer
      });

      const client = await typeMapped.acquire();
      try {
        const resp = await client.ping();
        assert.deepEqual(resp, Buffer.from('PONG'));
      } finally {
        client.release();
      }
    }, testOptions);

    testUtils.testWithClientSentinel('RedisSentinelClient.withTypeMapping override reaches dispatch', async sentinel => {
      // T2 / parity: every other proxy-options regression test hits top-level
      // `RedisSentinel`. The same getter/merge/dispatch fixes live on
      // `RedisSentinelClient` and need direct coverage.
      await sentinel.use(async client => {
        const typeMapped = client.withTypeMapping({
          [RESP_TYPES.SIMPLE_STRING]: Buffer
        });
        const resp = await typeMapped.ping();
        assert.deepEqual(resp, Buffer.from('PONG'));
      });
    }, testOptions);

    testUtils.testWithClientSentinel('RedisSentinelClient chained withCommandOptions(...).withTypeMapping(...) preserves earlier overrides', async sentinel => {
      // B2 parity: the leased client's `_commandOptionsProxy` had the same
      // chained-override bug as the top-level sentinel.
      await sentinel.use(async client => {
        const proxy = client
          .withCommandOptions({ asap: true })
          .withTypeMapping({ [RESP_TYPES.SIMPLE_STRING]: Buffer });
        assert.equal(proxy.commandOptions?.asap, true);
        const resp = await proxy.ping();
        assert.deepEqual(resp, Buffer.from('PONG'));
      });
    }, testOptions);

    testUtils.testWithClientSentinel('many readers', async sentinel => {
      await sentinel.set("x", 1);
      for (let i = 0; i < 10; i++) {
        if (await sentinel.get("x") == "1") {
          break;
        }
        await setTimeout(1000);
      }

      const promises: Array<Promise<string | null>> = [];
      for (let i = 0; i < 500; i++) {
        promises.push(sentinel.get("x"));
      }

      const resp = await Promise.all(promises);
      assert.equal(resp.length, 500);
      for (let i = 0; i < 500; i++) {
        assert.equal(resp[i], "1", `failed on match at ${i}`);
      }
    }, testOptions);

    testUtils.testWithClientSentinel('use', async sentinel => {
      await sentinel.use(
        async client => {
          await assert.doesNotReject(client.get('x'));
        }
      );
    }, testOptions);

    testUtils.testWithClientSentinel('watch does not carry over leases', async sentinel => {
      assert.equal(await sentinel.use(client => client.watch("x")), 'OK')
      assert.equal(await sentinel.use(client => client.set('x', 1)), 'OK');
      assert.deepEqual(await sentinel.use(client => client.multi().get('x').exec()), ['1']);
    }, testOptions);

    testUtils.testWithClientSentinel('plain pubsub - channel', async sentinel => {
      let pubSubResolve;
      const pubSubPromise = new Promise((res) => {
        pubSubResolve = res;
      });

      let tester = false;
      await sentinel.subscribe('test', () => {
        tester = true;
        pubSubResolve(1);
      })

      await sentinel.publish('test', 'hello world');
      await pubSubPromise;
      assert.equal(tester, true);

      // now unsubscribe
      tester = false;
      await sentinel.unsubscribe('test')
      await sentinel.publish('test', 'hello world');
      await setTimeout(1000);

      assert.equal(tester, false);
    }, testOptions);

    testUtils.testWithClientSentinel('plain pubsub - pattern', async sentinel => {
      let pubSubResolve;
      const pubSubPromise = new Promise((res) => {
        pubSubResolve = res;
      });

      let tester = false;
      await sentinel.pSubscribe('test*', () => {
        tester = true;
        pubSubResolve(1);
      })

      await sentinel.publish('testy', 'hello world');
      await pubSubPromise;
      assert.equal(tester, true);

      // now unsubscribe
      tester = false;
      await sentinel.pUnsubscribe('test*');
      await sentinel.publish('testy', 'hello world');
      await setTimeout(1000);

      assert.equal(tester, false);
  }, testOptions)

    testUtils.testWithClientSentinel('plain pubsub - sharded', async sentinel => {
      let pubSubResolve;
      const pubSubPromise = new Promise((res) => {
        pubSubResolve = res;
      });

      let tester = false;
      await sentinel.sSubscribe('test', () => {
        tester = true;
        if (pubSubResolve) pubSubResolve(1);
      })

      await sentinel.sPublish('test', 'hello world');
      await pubSubPromise;
      assert.equal(tester, true);

      // now unsubscribe
      tester = false;
      await sentinel.sUnsubscribe('test')
      await sentinel.sPublish('test', 'hello world');
      await setTimeout(1000);

      assert.equal(tester, false);
    }, testOptions);
  });
});

describe(`test with scripts`, () => {
  testUtils.testWithClientSentinel('with script', async sentinel => {
    const [, reply] = await Promise.all([
      sentinel.set('key', '2'),
      sentinel.square('key')
    ]);

    assert.equal(reply, 4);
  }, GLOBAL.SENTINEL.WITH_SCRIPT);

  testUtils.testWithClientSentinel('with script multi', async sentinel => {
    const reply = await sentinel.multi().set('key', 2).square('key').exec();
    assert.deepEqual(reply, ['OK', 4]);
  }, GLOBAL.SENTINEL.WITH_SCRIPT);

  testUtils.testWithClientSentinel('use with script', async sentinel => {
    await sentinel.use(
      async client => {
        assert.equal(await client.set('key', '2'), 'OK');
        assert.equal(await client.get('key'), '2');
        return client.square('key')
      }
    );
  }, GLOBAL.SENTINEL.WITH_SCRIPT)
});

describe(`test with functions`, () => {
  testUtils.testWithClientSentinel('with function', async sentinel => {
    await sentinel.functionLoad(
      MATH_FUNCTION.code,
      { REPLACE: true }
    );

    await sentinel.set('key', '2');
    const resp = await sentinel.math.square('key');

    assert.equal(resp, 4);
  }, GLOBAL.SENTINEL.WITH_FUNCTION);

  testUtils.testWithClientSentinel('with function multi', async sentinel => {
    await sentinel.functionLoad(
      MATH_FUNCTION.code,
      { REPLACE: true }
    );

    const reply = await sentinel.multi().set('key', 2).math.square('key').exec();
    assert.deepEqual(reply, ['OK', 4]);
  }, GLOBAL.SENTINEL.WITH_FUNCTION);

  testUtils.testWithClientSentinel('use with function', async sentinel => {
    await sentinel.functionLoad(
      MATH_FUNCTION.code,
      { REPLACE: true }
    );

    const reply = await sentinel.use(
      async client => {
        await client.set('key', '2');
        return client.math.square('key');
      }
    );

    assert.equal(reply, 4);
  }, GLOBAL.SENTINEL.WITH_FUNCTION);
});

describe(`test with modules`, () => {
  testUtils.testWithClientSentinel('with module', async sentinel => {
    const resp = await sentinel.bf.add('key', 'item')
    assert.equal(resp, true);
  }, GLOBAL.SENTINEL.WITH_MODULE);

  testUtils.testWithClientSentinel('with module multi', async sentinel => {
    const resp = await sentinel.multi().bf.add('key', 'item').exec();
    assert.deepEqual(resp, [true]);
  }, GLOBAL.SENTINEL.WITH_MODULE);

  testUtils.testWithClientSentinel('use with module', async sentinel => {
    const reply = await sentinel.use(
      async client => {
        return client.bf.add('key', 'item');
      }
    );

    assert.equal(reply, true);
  }, GLOBAL.SENTINEL.WITH_MODULE);
});

describe(`test with replica pool size 1`, () => {
  testUtils.testWithClientSentinel('client lease', async sentinel => {
    sentinel.on("error", () => { });

    const clientLease = await sentinel.acquire();
    clientLease.set('x', 456);

    let matched = false;
    /* waits for replication */
    for (let i = 0; i < 15; i++) {
      try {
        assert.equal(await sentinel.get("x"), '456');
        matched = true;
        break;
      } catch {
        await setTimeout(1000);
      }
    }

    clientLease.release();

    assert.equal(matched, true);
  }, GLOBAL.SENTINEL.WITH_REPLICA_POOL_SIZE_1);

  testUtils.testWithClientSentinel('block on pool', async sentinel => {
    const promise = sentinel.use(
      async client => {
        await setTimeout(1000);
        return await client.get("x");
      }
    )

    await sentinel.set("x", 1);
    assert.equal(await promise, null);
  }, GLOBAL.SENTINEL.WITH_REPLICA_POOL_SIZE_1);

  testUtils.testWithClientSentinel('pipeline', async sentinel => {
    const resp = await sentinel.multi().set('x', 1).get('x').execAsPipeline();
    assert.deepEqual(resp, ['OK', '1']);
  }, GLOBAL.SENTINEL.WITH_REPLICA_POOL_SIZE_1);
});

describe(`test with masterPoolSize 2, reserve client true`, () => {
  // TODO: flaky test, sometimes fails with `promise1 === null`
  testUtils.testWithClientSentinel('reserve client, takes a client out of pool', async sentinel => {
    const promise1 = sentinel.use(
      async client => {
        const val = await client.get("x");
        await client.set("x", 2);
        return val;
      }
    )

    const promise2 = sentinel.use(
      async client => {
        return client.get("x");
      }
    )

    await sentinel.set("x", 1);
    assert.equal(await promise1, "1");
    assert.equal(await promise2, "2");
  }, Object.assign(GLOBAL.SENTINEL.WITH_RESERVE_CLIENT_MASTER_POOL_SIZE_2, {skipTest: true}));
});

describe(`test with masterPoolSize 2`, () => {
  testUtils.testWithClientSentinel('multple clients', async sentinel => {
    sentinel.on("error", () => { });

    const promise = sentinel.use(
      async client => {
        await sentinel!.set("x", 1);
        await client.get("x");
      }
    )

    await assert.doesNotReject(promise);
  }, GLOBAL.SENTINEL.WITH_MASTER_POOL_SIZE_2);

  testUtils.testWithClientSentinel('concurrent commands give their master lease back', async sentinel => {
    // Regression: each concurrent command took its own master lease and neither
    // went back to the pool, so use() waited for a free client forever.
    await Promise.all([sentinel.ping(), sentinel.ping()]);

    const reply = await Promise.race([
      sentinel.use(client => client.ping()),
      setTimeout(1000, 'use() is still waiting for a master client')
    ]);
    assert.equal(reply, 'PONG');
  }, GLOBAL.SENTINEL.WITH_MASTER_POOL_SIZE_2);

  testUtils.testWithClientSentinel('lends at most masterPoolSize clients after a shared lease', async sentinel => {
    // Regression: the shared lease must go back to the pool exactly once, and a
    // later command must take a fresh one, or two use() calls get the same client.
    await Promise.all([sentinel.ping(), sentinel.ping()]);
    await sentinel.ping();

    let inUse = 0,
      maxInUse = 0;
    await Promise.all(Array.from({ length: 3 }, () => sentinel.use(async client => {
      maxInUse = Math.max(maxInUse, ++inUse);
      await client.ping();
      inUse--;
    })));
    assert.equal(maxInUse, 2);
  }, GLOBAL.SENTINEL.WITH_MASTER_POOL_SIZE_2);

  testUtils.testWithClientSentinel('use - watch - clean', async sentinel => {
    const promise = sentinel.use(async (client) => {
      await client.set("x", 1);
      await client.watch("x");
      return client.multi().get("x").exec();
    });

    assert.deepEqual(await promise, ['1']);
  }, GLOBAL.SENTINEL.WITH_MASTER_POOL_SIZE_2);

  testUtils.testWithClientSentinel('use - watch - dirty', async sentinel => {
    const promise = sentinel.use(async (client) => {
      await client.set('x', 1);
      await client.watch('x');
      await sentinel!.set('x', 2);
      return client.multi().get('x').exec();
    });

    await assert.rejects(promise, new WatchError());
  }, GLOBAL.SENTINEL.WITH_MASTER_POOL_SIZE_2);

  testUtils.testWithClientSentinel('lease - watch - clean', async sentinel => {
    const leasedClient = await sentinel.acquire();
    await leasedClient.set('x', 1);
    await leasedClient.watch('x');
    assert.deepEqual(await leasedClient.multi().get('x').exec(), ['1'])
  }, GLOBAL.SENTINEL.WITH_MASTER_POOL_SIZE_2);

  testUtils.testWithClientSentinel('lease - watch - dirty', async sentinel => {
    const leasedClient = await sentinel.acquire();
    await leasedClient.set('x', 1);
    await leasedClient.watch('x');
    await leasedClient.set('x', 2);

    await assert.rejects(leasedClient.multi().get('x').exec(), new WatchError());
  }, GLOBAL.SENTINEL.WITH_MASTER_POOL_SIZE_2);
});

async function steadyState(frame: SentinelFramework) {
  // wait a bit to ensure that sentinels are seeing eachother
  await setTimeout(2000)
  let checkedMaster = false;
  let checkedReplicas = false;
  while (!checkedMaster || !checkedReplicas) {
    if (!checkedMaster) {
      const master = await frame.sentinelMaster();
      if (master?.flags === 'master') {
        checkedMaster = true;
      }
    }
    if (!checkedReplicas) {
      const replicas = (await frame.sentinelReplicas());
      checkedReplicas = true;
      for (const replica of replicas!) {
        checkedReplicas &&= (replica.flags === 'slave');
      }
    }
  }
  let nodeResolve;
  const nodePromise = new Promise(res => {
    nodeResolve = res;
  })
  const seenNodes = new Set<number>();
  let sentinel: RedisSentinelType<RedisModules, RedisFunctions, RedisScripts, RespVersions, TypeMapping> | undefined;
  const tracer = [];
  try {
    sentinel = frame.getSentinelClient({ replicaPoolSize: 1, scanInterval: 2000 }, false)
      .on('topology-change', (event: RedisSentinelEvent) => {
        if (event.type == "MASTER_CHANGE" || event.type == "REPLICA_ADD") {
          seenNodes.add(event.node.port);
          if (seenNodes.size == frame.getAllNodesPort().length) {
            nodeResolve();
          }
        }
      }).on('error', () => { });
    sentinel.setTracer(tracer);
    await sentinel.connect();
    await nodePromise;

    await sentinel.flushAll();
  } finally {
    if (sentinel !== undefined) {
      sentinel.destroy();
    }
  }
}

describe('legacy tests', () => {
  const config: RedisSentinelConfig = { sentinelName: "test", numberOfNodes: 3, password: undefined };
  const frame = new SentinelFramework(config);
  const tracer = new Array<string>();
  let stopMeasuringBlocking = false;
  let longestDelta = 0;
  let longestTestDelta = 0;
  let last: number;


  describe('Sentinel Client', function () {
    let sentinel: RedisSentinelType<RedisModules, RedisFunctions, RedisScripts, RespVersions, TypeMapping> | undefined;

    beforeEach(async function () {
      this.timeout(15000);

      last = Date.now();

      function deltaMeasurer() {
        const delta = Date.now() - last;
        if (delta > longestDelta) {
          longestDelta = delta;
        }
        if (delta > longestTestDelta) {
          longestTestDelta = delta;
        }
        if (!stopMeasuringBlocking) {
          last = Date.now();
          setImmediate(deltaMeasurer);
        }
      }
      setImmediate(deltaMeasurer);
      await frame.spawnRedisSentinel();
      await frame.getAllRunning();
      await steadyState(frame);
      longestTestDelta = 0;
    })

    afterEach(async function () {
      this.timeout(60000);
      // avoid errors in afterEach that end testing
      if (sentinel !== undefined) {
        sentinel.on('error', () => { });
      }

      if (this!.currentTest!.state === 'failed') {
        console.log(`longest event loop blocked delta: ${longestDelta}`);
        console.log(`longest event loop blocked in failing test: ${longestTestDelta}`);
        console.log("trace:");
        for (const line of tracer) {
          console.log(line);
        }
        console.log(`sentinel object state:`)
        console.log(`master: ${JSON.stringify(sentinel?.getMasterNode())}`)
        console.log(`replicas: ${JSON.stringify(sentinel?.getReplicaNodes().entries)}`)
        const results = await Promise.all([
          frame.sentinelSentinels(),
          frame.sentinelMaster(),
          frame.sentinelReplicas()
        ])

        console.log(`sentinel sentinels:\n${JSON.stringify(results[0], undefined, '\t')}`);
        console.log(`sentinel master:\n${JSON.stringify(results[1], undefined, '\t')}`);
        console.log(`sentinel replicas:\n${JSON.stringify(results[2], undefined, '\t')}`);
        const { stdout } = await execAsync("docker ps -a");
        console.log(`docker stdout:\n${stdout}`);
        const ids = frame.getAllDockerIds();
        console.log("docker logs");
        for (const [id, port] of ids) {
          console.log(`${id}/${port}\n`);
          const { stdout } = await execAsync(`docker logs ${id}`, {maxBuffer: 8192 * 8192 * 4});
          console.log(stdout);
        }
      }
      tracer.length = 0;

      if (sentinel !== undefined) {
        await sentinel.destroy();
        sentinel = undefined;
      }

      stopMeasuringBlocking = true;

      await frame.cleanup();
    })

    it('use', async function () {
      this.timeout(60000);

      sentinel = frame.getSentinelClient({ replicaPoolSize: 1 });
      sentinel.on("error", () => { });
      await sentinel.connect();

      await sentinel.use(
        async (client: RedisSentinelClientType<RedisModules, RedisFunctions, RedisScripts, RespVersions, TypeMapping>, ) => {
          const masterNode = sentinel!.getMasterNode();
          await frame.stopNode(masterNode!.port.toString());
          await assert.doesNotReject(client.get('x'));
        }
      );
    });

    // Regression test for https://github.com/redis/node-redis/issues/3066
    //
    // When sentinel discovery succeeds but the resolved master is not
    // reachable (e.g. a TLS misconfiguration, or a firewalled address), the
    // master clients keep the default `reconnectStrategy` and retry forever,
    // so their `connect()` promises never settle and `connect()` used to hang
    // indefinitely with nothing to observe or catch. It should reject once
    // the connect retry loop gives up.
    it('connect() rejects instead of hanging when the resolved master is unreachable', async function () {
      this.timeout(60000);

      const masterPort = await frame.getMasterPort();

      sentinel = frame.getSentinelClient({
        // Remap only the master to an address nothing listens on, so master
        // connection attempts fail while sentinel discovery stays healthy,
        // matching the reported scenario.
        nodeAddressMap: (address: string) => {
          const [host, portStr] = address.split(':');
          if (Number(portStr) === masterPort) {
            return { host: '127.0.0.1', port: 1 };
          }
          return { host, port: Number(portStr) };
        },
        // Keep the test fast: give up after two rediscover attempts.
        maxCommandRediscovers: 2
      }, false);

      sentinel.on('error', () => { });

      await assert.rejects(sentinel.connect());

      // The failed connect must tear everything down: master clients keep
      // reconnecting per their `reconnectStrategy` after a failed first
      // attempt, and must not stay alive in the background once `connect()`
      // has rejected.
      assert.strictEqual(sentinel.isOpen, false);

      const lateErrors: Array<unknown> = [];
      sentinel.on('client-error', (err: unknown) => lateErrors.push(err));
      await setTimeout(1000);
      assert.strictEqual(lateErrors.length, 0);
    });

    // Same regression, reproducing the exact failure mode reported in #3066:
    // a TLS misconfiguration on the master clients. Connecting with TLS to a
    // plaintext Redis makes the handshake fail (while sentinel discovery,
    // which doesn't use `nodeClientOptions`, stays healthy) - no certificate
    // setup needed.
    it('connect() rejects when the master is unreachable over TLS', async function () {
      this.timeout(60000);

      sentinel = frame.getSentinelClient({
        nodeClientOptions: { socket: { tls: true, rejectUnauthorized: false } },
        maxCommandRediscovers: 2
      }, false);

      sentinel.on('error', () => { });

      await assert.rejects(sentinel.connect());
      assert.strictEqual(sentinel.isOpen, false);
    });

    // per-node errors are emitted as `client-error` on the internal; the
    // public client must re-emit them — the multi-db failure detector (and any
    // user diagnostics) listen on the public surface
    it('re-emits per-node client-error events on the public client', async function () {
      this.timeout(60000);

      const masterPort = await frame.getMasterPort();
      sentinel = frame.getSentinelClient({
        // master remapped to a dead address: node connects fail while
        // sentinel discovery stays healthy
        nodeAddressMap: (address: string) => {
          const [host, portStr] = address.split(':');
          if (Number(portStr) === masterPort) {
            return { host: '127.0.0.1', port: 1 };
          }
          return { host, port: Number(portStr) };
        },
        maxCommandRediscovers: 2
      }, false);

      sentinel.on('error', () => { });
      const clientErrors: Array<{ type: string; error: Error }> = [];
      sentinel.on('client-error', (event: { type: string; error: Error }) => clientErrors.push(event));

      await assert.rejects(sentinel.connect());

      assert.ok(clientErrors.length > 0, 'node connection failures must surface as public client-error events');
      assert.ok(clientErrors.every(event => event.error instanceof Error && typeof event.type === 'string'));
    });

    // stops master to force sentinel to update
    it('stop master', async function () {
      this.timeout(60000);

      sentinel = frame.getSentinelClient();
      sentinel.setTracer(tracer);
      sentinel.on("error", () => { });
      await sentinel.connect();

      tracer.push(`connected`);

      let masterChangeResolve;
      const masterChangePromise = new Promise((res) => {
        masterChangeResolve = res;
      })

      const masterNode = await sentinel.getMasterNode();
      sentinel.on('topology-change', (event: RedisSentinelEvent) => {
        tracer.push(`got topology-change event: ${JSON.stringify(event)}`);
        if (event.type === "MASTER_CHANGE" && event.node.port != masterNode!.port) {
          tracer.push(`got expected master change event`);
          masterChangeResolve(event.node);
        }
      });

      tracer.push(`stopping master node`);
      await frame.stopNode(masterNode!.port.toString());
      tracer.push(`stopped master node`);

      tracer.push(`waiting on master change promise`);
      const newMaster = await masterChangePromise as RedisNode;
      tracer.push(`got new master node of ${newMaster.port}`);
      assert.notEqual(masterNode!.port, newMaster.port);
    });

    // a failover drops readiness while reconfiguring (emits `reconnecting`) and
    // restores it once the new topology is connected (re-emits `ready`)
    it('emits reconnecting then ready across a failover', async function () {
      this.timeout(60000);

      sentinel = frame.getSentinelClient();
      sentinel.setTracer(tracer);
      sentinel.on('error', () => { });
      await sentinel.connect();

      let sawReconnecting = false;
      let readyAfterReconnectResolve: () => void;
      const readyAfterReconnect = new Promise<void>(res => { readyAfterReconnectResolve = res; });
      sentinel
        .on('reconnecting', () => { sawReconnecting = true; })
        .on('ready', () => { if (sawReconnecting) readyAfterReconnectResolve(); });

      const masterNode = sentinel.getMasterNode();
      tracer.push(`stopping master node`);
      await frame.stopNode(masterNode!.port.toString());

      // resolves only after a `reconnecting` followed by a `ready`; otherwise the
      // test times out, which is the failure signal we want
      await readyAfterReconnect;
      assert.ok(sawReconnecting);
    });

    // if master changes, client should make sure user knows watches are invalid
    it('watch across master change', async function () {
      this.timeout(60000);

      sentinel = frame.getSentinelClient({ masterPoolSize: 2 });
      sentinel.setTracer(tracer);
      sentinel.on("error", () => { });
      await sentinel.connect();

      tracer.push("connected");

      const client = await sentinel.acquire();
      tracer.push("acquired lease");

      await client.set("x", 1);
      await client.watch("x");

      tracer.push("did a watch on lease");

      let resolve;
      const promise = new Promise((res) => {
        resolve = res;
      })

      const masterNode = sentinel.getMasterNode();
      tracer.push(`got masterPort as ${masterNode!.port}`);

      sentinel.on('topology-change', (event: RedisSentinelEvent) => {
        tracer.push(`got topology-change event: ${JSON.stringify(event)}`);
        if (event.type === "MASTER_CHANGE" && event.node.port != masterNode!.port) {
          tracer.push("resolving promise");
          resolve(event.node);
        }
      });

      tracer.push("stopping master node");
      await frame.stopNode(masterNode!.port.toString());
      tracer.push("stopped master node and waiting on promise");

      const newMaster = await promise as RedisNode;
      tracer.push(`promise returned, newMaster = ${JSON.stringify(newMaster)}`);
      assert.notEqual(masterNode!.port, newMaster.port);
      tracer.push(`newMaster does not equal old master`);

      tracer.push(`waiting to assert that a multi/exec now fails`);
      await assert.rejects(async () => { await client.multi().get("x").exec() }, new Error("sentinel config changed in middle of a WATCH Transaction"));
      tracer.push(`asserted that a multi/exec now fails`);
    });

    // same as above, but set a watch before and after master change, shouldn't change the fact that watches are invalid
    it('watch before and after master change', async function () {
      this.timeout(60000);

      sentinel = frame.getSentinelClient({ masterPoolSize: 2 });
      sentinel.setTracer(tracer);
      sentinel.on("error", () => { });
      await sentinel.connect();
      tracer.push("connected");

      const client = await sentinel.acquire();
      tracer.push("got leased client");
      await client.set("x", 1);
      await client.watch("x");

      tracer.push("set and watched x");

      let resolve;
      const promise = new Promise((res) => {
        resolve = res;
      })

      const masterNode = sentinel.getMasterNode();
      tracer.push(`initial masterPort = ${masterNode!.port} `);

      sentinel.on('topology-change', (event: RedisSentinelEvent) => {
        tracer.push(`got topology-change event: ${JSON.stringify(event)}`);
        if (event.type === "MASTER_CHANGE" && event.node.port != masterNode!.port) {
          tracer.push("got a master change event that is not the same as before");
          resolve(event.node);
        }
      });

      tracer.push("stopping master");
      await frame.stopNode(masterNode!.port.toString());
      tracer.push("stopped master");

      tracer.push("waiting on master change promise");
      const newMaster = await promise as RedisNode;
      tracer.push(`got master change port as ${newMaster.port}`);
      assert.notEqual(masterNode!.port, newMaster.port);

      tracer.push("watching again, shouldn't matter");
      await client.watch("y");

      tracer.push("expecting multi to be rejected");
      await assert.rejects(async () => { await client.multi().get("x").exec() }, new Error("sentinel config changed in middle of a WATCH Transaction"));
      tracer.push("multi was rejected");
    });


    // pubsub continues to work, even with a master change
    it('pubsub - channel - with master change', async function () {
      this.timeout(60000);

      sentinel = frame.getSentinelClient();
      sentinel.setTracer(tracer);
      sentinel.on("error", () => { });
      await sentinel.connect();
      tracer.push(`connected`);

      let pubSubResolve;
      const pubSubPromise = new Promise((res) => {
        pubSubResolve = res;
      })

      let tester = false;
      await sentinel.subscribe('test', () => {
        tracer.push(`got pubsub message`);
        tester = true;
        pubSubResolve(1);
      })

      let masterChangeResolve;
      const masterChangePromise = new Promise((res) => {
        masterChangeResolve = res;
      })

      const masterNode = sentinel.getMasterNode();
      tracer.push(`got masterPort as ${masterNode!.port}`);

      sentinel.on('topology-change', (event: RedisSentinelEvent) => {
        tracer.push(`got topology-change event: ${JSON.stringify(event)}`);
        if (event.type === "MASTER_CHANGE" && event.node.port != masterNode!.port) {
          tracer.push("got a master change event that is not the same as before");
          masterChangeResolve(event.node);
        }
      });

      tracer.push("stopping master");
      await frame.stopNode(masterNode!.port.toString());
      tracer.push("stopped master and waiting on change promise");

      const newMaster = await masterChangePromise as RedisNode;
      tracer.push(`got master change port as ${newMaster.port}`);
      assert.notEqual(masterNode!.port, newMaster.port);

      tracer.push(`publishing pubsub message`);
      await sentinel.publish('test', 'hello world');
      tracer.push(`published pubsub message and waiting pn pubsub promise`);
      await pubSubPromise;
      tracer.push(`got pubsub promise`);

      assert.equal(tester, true);

      // now unsubscribe
      tester = false
      await sentinel.unsubscribe('test')
      await sentinel.publish('test', 'hello world');
      await setTimeout(1000);

      assert.equal(tester, false);
    });

    it('pubsub - pattern - with master change', async function () {
      this.timeout(60000);

      sentinel = frame.getSentinelClient();
      sentinel.setTracer(tracer);
      sentinel.on("error", () => { });
      await sentinel.connect();
      tracer.push(`connected`);

      let pubSubResolve;
      const pubSubPromise = new Promise((res) => {
        pubSubResolve = res;
      })

      let tester = false;
      await sentinel.pSubscribe('test*', () => {
        tracer.push(`got pubsub message`);
        tester = true;
        pubSubResolve(1);
      })

      let masterChangeResolve;
      const masterChangePromise = new Promise((res) => {
        masterChangeResolve = res;
      })

      const masterNode = sentinel.getMasterNode();
      tracer.push(`got masterPort as ${masterNode!.port}`);

      sentinel.on('topology-change', (event: RedisSentinelEvent) => {
        tracer.push(`got topology-change event: ${JSON.stringify(event)}`);
        if (event.type === "MASTER_CHANGE" && event.node.port != masterNode!.port) {
          tracer.push("got a master change event that is not the same as before");
          masterChangeResolve(event.node);
        }
      });

      tracer.push("stopping master");
      await frame.stopNode(masterNode!.port.toString());
      tracer.push("stopped master and waiting on master change promise");

      const newMaster = await masterChangePromise as RedisNode;
      tracer.push(`got master change port as ${newMaster.port}`);
      assert.notEqual(masterNode!.port, newMaster.port);

      tracer.push(`publishing pubsub message`);
      await sentinel.publish('testy', 'hello world');
      tracer.push(`published pubsub message and waiting on pubsub promise`);
      await pubSubPromise;
      tracer.push(`got pubsub promise`);
      assert.equal(tester, true);

      // now unsubscribe
      tester = false
      await sentinel.pUnsubscribe('test*');
      await sentinel.publish('testy', 'hello world');
      await setTimeout(1000);

      assert.equal(tester, false);
    });

    // if we stop a node, the comand should "retry" until we reconfigure topology and execute on new topology
    it('command immeaditely after stopping master', async function () {
      this.timeout(60000);

      sentinel = frame.getSentinelClient();
      sentinel.setTracer(tracer);
      sentinel.on("error", () => { });
      await sentinel.connect();

      tracer.push("connected");

      let masterChangeResolve;
      const masterChangePromise = new Promise((res) => {
        masterChangeResolve = res;
      })

      const masterNode = sentinel.getMasterNode();
      tracer.push(`original master port = ${masterNode!.port}`);

      let changeCount = 0;
      sentinel.on('topology-change', (event: RedisSentinelEvent) => {
        tracer.push(`got topology-change event: ${JSON.stringify(event)}`);
        if (event.type === "MASTER_CHANGE" && event.node.port != masterNode!.port) {
          changeCount++;
          tracer.push(`got topology-change event we expected`);
          masterChangeResolve(event.node);
        }
      });

      tracer.push(`stopping masterNode`);
      await frame.stopNode(masterNode!.port.toString());
      tracer.push(`stopped masterNode`);
      assert.equal(await sentinel.set('x', 123), 'OK');
      tracer.push(`did the set operation`);
      const presumamblyNewMaster = sentinel.getMasterNode();
      tracer.push(`new master node seems to be ${presumamblyNewMaster?.port} and waiting on master change promise`);

      const newMaster = await masterChangePromise as RedisNode;
      tracer.push(`got new masternode event saying master is at ${newMaster.port}`);
      assert.notEqual(masterNode!.port, newMaster.port);

      tracer.push(`doing the get`);
      const val = await sentinel.get('x');
      tracer.push(`did the get and got ${val}`);
      const newestMaster = sentinel.getMasterNode()
      tracer.push(`after get, we see master as ${newestMaster?.port}`);

      switch (changeCount) {
        case 1:
          // if we only changed masters once, we should have the proper value
          assert.equal(val, '123');
          break;
        case 2:
          // we changed masters twice quickly, so probably didn't replicate
          // therefore, this is soewhat flakey, but the above is the common case
          assert(val == '123' || val == null);
          break;
        default:
          assert(false, "unexpected case");
      }
    });

    it('shutdown sentinel node', async function () {
      this.timeout(60000);
      sentinel = frame.getSentinelClient();
      sentinel.setTracer(tracer);
      sentinel.on("error", () => { });
      await sentinel.connect();
      tracer.push("connected");

      let sentinelChangeResolve;
      const sentinelChangePromise = new Promise((res) => {
        sentinelChangeResolve = res;
      })

      const sentinelNode = sentinel.getSentinelNode();
      tracer.push(`sentinelNode = ${sentinelNode?.port}`)

      sentinel.on('topology-change', (event: RedisSentinelEvent) => {
        tracer.push(`got topology-change event: ${JSON.stringify(event)}`);
        if (event.type === "SENTINEL_CHANGE") {
          tracer.push("got sentinel change event");
          sentinelChangeResolve(event.node);
        }
      });

      tracer.push("Stopping sentinel node");
      await frame.stopSentinel(sentinelNode!.port.toString());
      tracer.push("Stopped sentinel node and waiting on sentinel change promise");
      const newSentinel = await sentinelChangePromise as RedisNode;
      tracer.push("got sentinel change promise");
      assert.notEqual(sentinelNode!.port, newSentinel.port);
    });

    it('Should recover after full outage', async function () {
      this.timeout(120000);

      const allSentinelPorts = frame.getAllSentinelsPort();
      const primarySentinelPort = allSentinelPorts[0];
      const extraSentinelPorts = allSentinelPorts.slice(1);

      // Keep only one sentinel reachable for the test.
      await Promise.all(extraSentinelPorts.map(port => frame.stopSentinel(port.toString())));
      await setTimeout(1500);

      sentinel = RedisSentinel.create({
        name: config.sentinelName,
        sentinelRootNodes: [{ host: '127.0.0.1', port: primarySentinelPort }],
        RESP: 3,
        scanInterval: 250
      });
      sentinel.setTracer(tracer);
      sentinel.on("error", () => { });
      await sentinel.connect();

      await sentinel.set('some-key', 'value');
      assert.equal(await sentinel.get('some-key'), 'value');

      const allNodePorts = frame.getAllNodesPort();
      // Simulate full outage (all Redis nodes + the single configured sentinel).
      await Promise.all(allNodePorts.map(port => frame.stopNode(port.toString())));
      await frame.stopSentinel(primarySentinelPort.toString());

      const timedGet = async () => {
        const getPromise = sentinel!.get('some-key');
        void getPromise.catch(() => undefined); // Promise.race may timeout first.

        return Promise.race([
          getPromise,
          setTimeout(1000).then(() => {
            throw new Error('1s Timeout');
          })
        ]);
      };

      const pollResults: Array<{ phase: 'outage' | 'recovery'; status: 'success' | 'timeout' | 'error' }> = [];
      const pollLoop = async (phase: 'outage' | 'recovery', rounds: number) => {
        for (let i = 0; i < rounds; i++) {
          try {
            await timedGet();
            pollResults.push({ phase, status: 'success' });
          } catch (err) {
            const message = (err as { message?: string })?.message;
            pollResults.push({
              phase,
              status: message === '1s Timeout' ? 'timeout' : 'error'
            });
          }
          await setTimeout(3000);
        }
      };

      // Match the issue's periodic GET calls while outage is active.
      await pollLoop('outage', 3);

      // Bring only the single configured sentinel back; keep extra sentinels down.
      await Promise.all(allNodePorts.map(port => frame.restartNode(port.toString())));
      await frame.restartSentinel(primarySentinelPort.toString());

      // Continue periodic GET loop and assert recovery.
      await pollLoop('recovery', 5);

      const sawOutageFailure = pollResults.some(result =>
        result.phase === 'outage' && result.status !== 'success'
      );
      assert.equal(sawOutageFailure, true, 'expected GET failures during outage');

      const sawRecoverySuccess = pollResults.some(result =>
        result.phase === 'recovery' && result.status === 'success'
      );
      assert.equal(sawRecoverySuccess, true, 'expected periodic GET to recover after restart');
    });

    // Regression: when the only reachable sentinel restarted, the closed sentinel client was
    // kept, so its +switch-master subscription was gone and the next failover was missed.
    it('reopens the sentinel client after the only sentinel restarts', async function () {
      this.timeout(120000);

      const [sentinelPort, ...extraSentinelPorts] = frame.getAllSentinelsPort();
      await Promise.all(extraSentinelPorts.map(port => frame.stopSentinel(port.toString())));

      sentinel = RedisSentinel.create({
        name: config.sentinelName,
        sentinelRootNodes: [{ host: '127.0.0.1', port: sentinelPort }],
        scanInterval: 0
      });
      sentinel.setTracer(tracer);
      sentinel.on('error', () => { });
      await sentinel.connect();

      await frame.stopSentinel(sentinelPort.toString());
      await frame.restartSentinel(sentinelPort.toString());
      // give the reset started by the sentinel client's error time to reach the restarted sentinel
      await setTimeout(3000);
      await Promise.all(extraSentinelPorts.map(port => frame.restartSentinel(port.toString())));

      const masterNode = sentinel.getMasterNode()!;
      const masterChange = new Promise<RedisNode>(resolve => {
        sentinel!.on('topology-change', (event: RedisSentinelEvent) => {
          if (event.type === 'MASTER_CHANGE') resolve(event.node);
        });
      });
      await frame.stopNode(masterNode.port.toString());

      const newMaster = await Promise.race([
        masterChange,
        setTimeout(30000).then(() => { throw new Error('no MASTER_CHANGE after the failover'); })
      ]);
      assert.notEqual(newMaster.port, masterNode.port);
    });

    // Regression test for https://github.com/redis/node-redis/issues/3385
    //
    // The rediscovery cap previously applied only before the first successful
    // connect. A later full Sentinel outage left an operation waiting on the
    // rediscovery loop forever.
    it('rejects a command after rediscovery reaches its cap following a full outage', async function () {
      this.timeout(30000);

      sentinel = frame.getSentinelClient({
        maxCommandRediscovers: 1,
        commandOptions: { timeout: undefined }
      });
      sentinel.on('error', () => { });
      await sentinel.connect();

      await Promise.all([
        ...frame.getAllNodesPort().map(port => frame.stopNode(port.toString())),
        ...frame.getAllSentinelsPort().map(port => frame.stopSentinel(port.toString()))
      ]);

      const timeoutError = new Error('rediscovery cap was not enforced');
      const result = await Promise.race([
        sentinel.get('some-key').then(
          () => new Error('command unexpectedly resolved'),
          err => err
        ),
        setTimeout(5000).then(() => timeoutError)
      ]);

      assert.ok(result instanceof Error);
      assert.notStrictEqual(result, timeoutError);
      assert.notStrictEqual(result.message, 'command unexpectedly resolved');
    });

    it('emits an error when background rediscovery reaches its cap', async function () {
      this.timeout(30000);

      sentinel = frame.getSentinelClient({
        maxCommandRediscovers: 0,
        passthroughClientErrorEvents: false
      });
      await sentinel.connect();

      // Stopping the sentinels emits more than one error. Keep the listener
      // until teardown, so a later error does not go unhandled.
      const client = sentinel;
      const backgroundError = new Promise<unknown>(resolve => client.on('error', resolve));
      await Promise.all(frame.getAllSentinelsPort().map(port => frame.stopSentinel(port.toString())));

      const err = await Promise.race([
        backgroundError,
        setTimeout(5000).then(() => {
          throw new Error('background rediscovery did not surface an error');
        })
      ]);
      assert.ok(err instanceof Error);
    });

    it('timer works, and updates sentinel list', async function () {
      this.timeout(60000);

      sentinel = frame.getSentinelClient({ scanInterval: 1000 });
      sentinel.setTracer(tracer);
      await sentinel.connect();
      tracer.push("connected");

      let sentinelChangeResolve;
      const sentinelChangePromise = new Promise((res) => {
        sentinelChangeResolve = res;
      })

      sentinel.on('topology-change', (event: RedisSentinelEvent) => {
        tracer.push(`got topology-change event: ${JSON.stringify(event)}`);
        if (event.type === "SENTINE_LIST_CHANGE" && event.size == 4) {
          tracer.push(`got sentinel list change event with right size`);
          sentinelChangeResolve(event.size);
        }
      });

      tracer.push(`adding sentinel`);
      await frame.addSentinel();
      tracer.push(`added sentinel and waiting on sentinel change promise`);
      const newSentinelSize = await sentinelChangePromise as number;

      assert.equal(newSentinelSize, 4);
    });

    it('stop replica, bring back replica', async function () {
      this.timeout(60000);

      sentinel = frame.getSentinelClient({ replicaPoolSize: 1 });
      sentinel.setTracer(tracer);
      sentinel.on('error', () => { });
      await sentinel.connect();
      tracer.push("connected");

      let sentinelRemoveResolve;
      const sentinelRemovePromise = new Promise((res) => {
        sentinelRemoveResolve = res;
      })

      const replicaPort = await frame.getRandonNonMasterNode();

      sentinel.on('topology-change', (event: RedisSentinelEvent) => {
        tracer.push(`got topology-change event: ${JSON.stringify(event)}`);
        if (event.type === "REPLICA_REMOVE") {
          if (event.node.port.toString() == replicaPort) {
            tracer.push("got expected replica removed event");
            sentinelRemoveResolve(event.node);
          } else {
            tracer.push(`got replica removed event for a different node: ${event.node.port}`);
          }
        }
      });

      tracer.push(`replicaPort = ${replicaPort} and stopping it`);
      await frame.stopNode(replicaPort);
      tracer.push("stopped replica and waiting on sentinel removed promise");
      const stoppedNode = await sentinelRemovePromise as RedisNode;
      tracer.push("got removed promise");
      assert.equal(stoppedNode.port, Number(replicaPort));

      let sentinelRestartedResolve;
      const sentinelRestartedPromise = new Promise((res) => {
        sentinelRestartedResolve = res;
      })

      sentinel.on('topology-change', (event: RedisSentinelEvent) => {
        tracer.push(`got topology-change event: ${JSON.stringify(event)}`);
        if (event.type === "REPLICA_ADD") {
          tracer.push("got replica added event");
          sentinelRestartedResolve(event.node);
        }
      });

      tracer.push("restarting replica");
      await frame.restartNode(replicaPort);
      tracer.push("restarted replica and waiting on restart promise");
      const restartedNode = await sentinelRestartedPromise as RedisNode;
      tracer.push("got restarted promise");
      assert.equal(restartedNode.port, Number(replicaPort));
    })

    it('add a node / new replica', async function () {
      this.timeout(60000);

      sentinel = frame.getSentinelClient({ scanInterval: 2000, replicaPoolSize: 1 });
      sentinel.setTracer(tracer);
      // need to handle errors, as the spawning a new docker node can cause existing connections to time out
      sentinel.on('error', () => { });
      await sentinel.connect();
      tracer.push("connected");

      let nodeAddedResolve: (value: RedisNode) => void;
      const nodeAddedPromise = new Promise((res) => {
        nodeAddedResolve = res as (value: RedisNode) => void;
      });

      const portSet = new Set<number>();
      for (const port of frame.getAllNodesPort()) {
        portSet.add(port);
      }

      // "on" and not "once" as due to connection timeouts, can happen multiple times, and want right one
      sentinel.on('topology-change', (event: RedisSentinelEvent) => {
        tracer.push(`got topology-change event: ${JSON.stringify(event)}`);
        if (event.type === "REPLICA_ADD") {
          if (!portSet.has(event.node.port)) {
            tracer.push("got expected replica added event");
            nodeAddedResolve(event.node);
          }
        }
      });

      tracer.push("adding node");
      await frame.addNode();
      tracer.push("added node and waiting on added promise");
      await nodeAddedPromise;
    })

    it('with client side caching', async function() {
      this.timeout(30000);
      const csc = new BasicPooledClientSideCache();

      sentinel = frame.getSentinelClient({nodeClientOptions: {RESP: 3 as const}, RESP: 3 as const, clientSideCache: csc, masterPoolSize: 5});
      await sentinel.connect();

      await sentinel.set('x', 1);
      await sentinel.get('x');
      await sentinel.get('x');
      await sentinel.get('x');
      await sentinel.get('x');

      assert.equal(1, csc.stats().missCount);
      assert.equal(3, csc.stats().hitCount);

      const invalidatePromise = once(csc, 'invalidate');
      await sentinel.set('x', 2);
      await invalidatePromise;
      await sentinel.get('x');
      await sentinel.get('x');
      await sentinel.get('x');
      await sentinel.get('x');

      assert.equal(csc.stats().missCount, 2);
      assert.equal(csc.stats().hitCount, 6);
    })
  });

  describe('scanIterator tests', () => {
    // scanIterator listens for MASTER_CHANGE on the internal emitter, where real
    // topology events start. Capture that emitter as the first page subscribes.
    async function startIterator<T>(iter: AsyncIterator<T>) {
      const on = spy(RedisSentinelInternal.prototype, 'on');
      try {
        const firstPage = await iter.next();
        const call = on.getCalls().find(call => call.args[0] === 'topology-change');
        assert.ok(call, 'scanIterator must listen for topology-change on the internal emitter');
        return { firstPage, internal: call.thisValue as EventEmitter };
      } finally {
        on.restore();
      }
    }

    testUtils.testWithClientSentinel('should iterate through all keys in normal operation', async sentinel => {
      // Set up test data
      const testKeys = new Set<string>();
      const entries: Array<string> = [];
      
      // Create 50 test keys to ensure we get multiple scan iterations
      for (let i = 0; i < 50; i++) {
        const key = `scantest:${i}`;
        testKeys.add(key);
        entries.push(key, `value${i}`);
      }

      // Insert all test data
      await sentinel.mSet(entries);

      // Collect all keys using scanIterator
      const foundKeys = new Set<string>();
      for await (const keyBatch of sentinel.scanIterator({ MATCH: 'scantest:*' })) {
        for (const key of keyBatch) {
          foundKeys.add(key);
        }
      }

      // Verify all keys were found
      assert.deepEqual(testKeys, foundKeys);
    }, GLOBAL.SENTINEL.OPEN);

    testUtils.testWithClientSentinel('should respect MATCH pattern', async sentinel => {
      // Set up test data with different patterns
      await sentinel.mSet([
        'match:1', 'value1',
        'match:2', 'value2', 
        'nomatch:1', 'value3',
        'nomatch:2', 'value4'
      ]);

      const foundKeys = new Set<string>();
      for await (const keyBatch of sentinel.scanIterator({ MATCH: 'match:*' })) {
        for (const key of keyBatch) {
          foundKeys.add(key);
        }
      }

      const expectedKeys = new Set(['match:1', 'match:2']);
      assert.deepEqual(foundKeys, expectedKeys);
    }, GLOBAL.SENTINEL.OPEN);

    testUtils.testWithClientSentinel('should not deadlock when consumer runs commands inside the loop with masterPoolSize 1', async sentinel => {
      const entries: Array<string> = [];
      for (let i = 0; i < 20; i++) {
        entries.push(`deadlock:${i}`, `value${i}`);
      }
      await sentinel.mSet(entries);

      const collected = new Map<string, string | null>();
      for await (const keyBatch of sentinel.scanIterator({ MATCH: 'deadlock:*', COUNT: 5 })) {
        if (keyBatch.length === 0) continue;
        const values = await sentinel.mGet(keyBatch);
        keyBatch.forEach((key, i) => collected.set(key, values[i]));
      }

      assert.equal(collected.size, 20);
      for (let i = 0; i < 20; i++) {
        assert.equal(collected.get(`deadlock:${i}`), `value${i}`);
      }
    }, GLOBAL.SENTINEL.OPEN);

    testUtils.testWithClientSentinel('should throw ScanIteratorInterruptedError on the next page after MASTER_CHANGE is observed', async sentinel => {
      const entries: Array<string> = [];
      for (let i = 0; i < 200; i++) {
        entries.push(`master-change-mid:${i}`, String(i));
      }
      await sentinel.mSet(entries);

      const iter = sentinel.scanIterator({ MATCH: 'master-change-mid:*', COUNT: 10 });
      // First page: cursor must come back non-zero so the iterator still has
      // work to do after the synthetic event fires.
      const { firstPage, internal } = await startIterator(iter);
      assert.equal(firstPage.done, false, 'first page must not terminate iteration');

      internal.emit('topology-change', {
        type: 'MASTER_CHANGE',
        node: { host: 'synthetic', port: 0 }
      });

      await assert.rejects(iter.next(), ScanIteratorInterruptedError);
    }, GLOBAL.SENTINEL.OPEN);

    testUtils.testWithClientSentinel('should throw ScanIteratorInterruptedError when MASTER_CHANGE fires during _execute (after pre-check, before scan)', async sentinel => {
      const entries: Array<string> = [];
      for (let i = 0; i < 200; i++) {
        entries.push(`master-change-race:${i}`, String(i));
      }
      await sentinel.mSet(entries);

      let executeCalls = 0;
      let internal: EventEmitter | undefined;
      const sentinelAny = sentinel as unknown as {
        _execute: (
          isReadonly: boolean | undefined,
          fn: (client: unknown) => Promise<unknown>
        ) => Promise<unknown>;
      };
      const realExecute = sentinelAny._execute.bind(sentinel);
      sentinelAny._execute = function (isReadonly, fn) {
        executeCalls++;
        // On the second SCAN call the iterator already ran its pre-check at the
        // top of the loop (masterChanged was still false). Fire MASTER_CHANGE
        // synchronously inside _execute so the listener flips masterChanged
        // before the lambda passed to _execute is invoked. Without the
        // in-lambda re-check, scan would proceed against the (now potentially
        // stale) lease and the failure would be silent.
        if (executeCalls === 2) {
          internal!.emit('topology-change', {
            type: 'MASTER_CHANGE',
            node: { host: 'synthetic', port: 0 }
          });
        }
        return realExecute(isReadonly, fn);
      };

      try {
        const iter = sentinel.scanIterator({ MATCH: 'master-change-race:*', COUNT: 10 });
        const started = await startIterator(iter);
        internal = started.internal;
        assert.equal(started.firstPage.done, false, 'first page must not terminate iteration');

        await assert.rejects(iter.next(), ScanIteratorInterruptedError);
      } finally {
        sentinelAny._execute = realExecute;
      }
    }, GLOBAL.SENTINEL.OPEN);

    testUtils.testWithClientSentinel(
      'should terminate when Blob String type mapping returns the cursor as a Buffer',
      async sentinel => {
        // Regression: comparing the (Buffer) cursor to the literal string '0'
        // with !== never becomes false, so the iterator looped forever.
        await sentinel.mSet([
          'buffer-cursor:1', '1',
          'buffer-cursor:2', '2'
        ]);

        const found = new Set<string>();
        for await (const keyBatch of sentinel.scanIterator({ MATCH: 'buffer-cursor:*' })) {
          for (const key of keyBatch) {
            found.add(key.toString());
          }
        }

        assert.deepEqual(found, new Set(['buffer-cursor:1', 'buffer-cursor:2']));
      },
      {
        ...GLOBAL.SENTINEL.OPEN,
        clientOptions: {
          commandOptions: {
            typeMapping: { [RESP_TYPES.BLOB_STRING]: Buffer }
          }
        }
      }
    );

    testUtils.testWithClientSentinel('should forward a user-supplied cursor to SCAN on the first call', async sentinel => {
      await sentinel.mSet([
        'cursor-opt:1', '1',
        'cursor-opt:2', '2'
      ]);

      const seenCursors: Array<string> = [];
      const sentinelAny = sentinel as unknown as {
        _execute: (
          isReadonly: boolean | undefined,
          fn: (client: unknown) => Promise<unknown>
        ) => Promise<unknown>;
      };
      const realExecute = sentinelAny._execute.bind(sentinel);
      sentinelAny._execute = function (isReadonly, fn) {
        return realExecute(isReadonly, (client: unknown) => {
          const wrapped = new Proxy(client as object, {
            get(target, prop, receiver) {
              if (prop === 'scan') {
                return (cursor: RedisArgument, opts: unknown) => {
                  seenCursors.push(cursor.toString());
                  return (target as { scan: (c: RedisArgument, o: unknown) => unknown }).scan(cursor, opts);
                };
              }
              return Reflect.get(target, prop, receiver);
            }
          });
          return fn(wrapped);
        });
      };

      try {
        const iter = sentinel.scanIterator({ MATCH: 'cursor-opt:*', cursor: '7' });
        await iter.next();
        await iter.return?.(undefined);
      } finally {
        sentinelAny._execute = realExecute;
      }

      assert.equal(seenCursors[0], '7', 'first SCAN call must use the user-supplied cursor');
    }, GLOBAL.SENTINEL.OPEN);

    testUtils.testWithClientSentinel('should remove the topology-change listener when the consumer breaks early', async sentinel => {
      await sentinel.mSet([
        'cleanup:1', '1',
        'cleanup:2', '2'
      ]);

      const iter = sentinel.scanIterator({ MATCH: 'cleanup:*' });
      const { internal } = await startIterator(iter);
      const during = internal.listenerCount('topology-change');
      // what `break` in a `for await` loop calls
      await iter.return!(undefined);
      assert.equal(
        internal.listenerCount('topology-change'),
        during - 1,
        'scanIterator must detach its topology-change listener on early break'
      );
    }, GLOBAL.SENTINEL.OPEN);

    testUtils.testWithClientSentinel(
      'should iterate without hanging when reserveClient:true and masterPoolSize:1',
      async sentinel => {
        // Regression: connect() consumes the only master lease into the
        // reserved client, so an acquire() inside scanIterator would block
        // forever on an empty pool. Routing through _execute reuses the
        // reserved lease instead.
        await sentinel.mSet([
          'reserve-scan:1', '1',
          'reserve-scan:2', '2'
        ]);

        const found = new Set<string>();
        for await (const keyBatch of sentinel.scanIterator({ MATCH: 'reserve-scan:*' })) {
          for (const key of keyBatch) found.add(key);
        }

        assert.deepEqual(found, new Set(['reserve-scan:1', 'reserve-scan:2']));
      },
      {
        ...GLOBAL.SENTINEL.OPEN,
        reserveClient: true,
        masterPoolSize: 1
      }
    );
  });

  describe('scanIterator with master failover', () => {
    const config: RedisSentinelConfig = { sentinelName: "test", numberOfNodes: 3, password: undefined };
    const frame = new SentinelFramework(config);
    let sentinel: RedisSentinelType<RedisModules, RedisFunctions, RedisScripts, RespVersions, TypeMapping> | undefined;
    const tracer: Array<string> = [];

    beforeEach(async function () {
      this.timeout(60000);
      await frame.spawnRedisSentinel();
      await frame.getAllRunning();
      await steadyState(frame);
    });

    afterEach(async function () {
      this.timeout(60000);
      if (sentinel !== undefined) {
        sentinel.destroy();
        sentinel = undefined;
      }
      await frame.cleanup();
    });

    it('should throw when master changes during iteration', async function () {
      this.timeout(60000);

      sentinel = frame.getSentinelClient({ scanInterval: 1000 });
      sentinel.setTracer(tracer);
      sentinel.on("error", () => {});
      await sentinel.connect();

      const entries: Array<string> = [];
      for (let i = 0; i < 100; i++) {
        entries.push(`failovertest:${i}`, `value${i}`);
      }

      await sentinel.mSet(entries);
      // Wait for added keys to be replicated
      await setTimeout(2000);

      let masterChangeDetected = false;
      let iterationCount = 0;
      const foundKeys = new Set<string>();

      sentinel.on("topology-change", (event: RedisSentinelEvent) => {
        if (event.type === "MASTER_CHANGE") {
          masterChangeDetected = true;
          tracer.push(`Master change detected during scan: ${event.node.port}`);
        }
      });

      const originalMaster = sentinel.getMasterNode();
      tracer.push(`Original master port: ${originalMaster?.port}`);

      const scanIterator = sentinel.scanIterator({
        MATCH: "failovertest:*",
        COUNT: 10,
      });

      let caught: unknown;
      try {
        for await (const keyBatch of scanIterator) {
          iterationCount++;
          if (iterationCount === 1) {
            tracer.push(
              `Triggering master failover by stopping node ${originalMaster?.port}`
            );
            await frame.stopNode(originalMaster!.port.toString());
            tracer.push(`Master node stopped`);
          }
          tracer.push(
            `Scan iteration ${iterationCount}, got ${keyBatch.length} keys`
          );

          for (const key of keyBatch) {
            foundKeys.add(key);
          }
        }
      } catch (error) {
        caught = error;
        tracer.push(`Error during scan: ${error}`);
      }

      // The error may be either ScanIteratorInterruptedError (if the
      // topology-change event was observed before the next scan call) or a
      // raw connection-class error (if the dropped socket raced ahead of the
      // Sentinel down detection — usually gated by down-after-milliseconds).
      // Both outcomes are valid; what matters is that the iteration does not
      // silently continue across the failover.
      assert.ok(
        caught instanceof Error,
        `iteration must throw on master failover, got ${caught}`
      );
      assert.equal(
        masterChangeDetected,
        true,
        "Master change should have been detected"
      );

      const newMaster = sentinel.getMasterNode();
      tracer.push(`New master port: ${newMaster?.port}`);
      assert.notEqual(
        originalMaster?.port,
        newMaster?.port,
        "Master should have changed"
      );
    });

    // This test waits for MASTER_CHANGE to fire before constructing the
    // iterator, so the iterator never sees a failover in flight — it only
    // verifies that a scan started after a completed failover talks to the
    // new master. The in-flight-failover case is covered by the test above.
    it('should iterate against the new master when failover completes before scan starts', async function () {
      this.timeout(60000);

      sentinel = frame.getSentinelClient({ scanInterval: 1000 });
      sentinel.setTracer(tracer);
      sentinel.on("error", () => { });
      await sentinel.connect();

      // Set up test data
      const entries: Array<string> = [];
      for (let i = 0; i < 30; i++) {
        entries.push(`startfailover:${i}`, `value${i}`);
      }
      await sentinel.mSet(entries);

      // Wait for addded keys to be replicated
      await setTimeout(2000);

      // Get original master and trigger immediate failover
      const originalMaster = sentinel.getMasterNode();
      
      // Stop master immediately before starting scan
      await frame.stopNode(originalMaster!.port.toString());
      
      let masterChangeDetected = false;
      let masterChangeResolve: () => void;
      const masterChangePromise = new Promise<void>((resolve) => {
        masterChangeResolve = resolve;
      });

      // Listen for manifest change events
      sentinel.on('topology-change', (event: RedisSentinelEvent) => {
        if (event.type === "MASTER_CHANGE" && event.node.port !== originalMaster!.port) {
          masterChangeDetected = true;
          tracer.push(`Master change detected during scan: ${event.node.port}`);
          if (masterChangeResolve) masterChangeResolve();
        }
      });

      await masterChangePromise;

      // Now start scan - should work with new master
      const foundKeys = new Set<string>();
      for await (const keyBatch of sentinel.scanIterator({ MATCH: 'startfailover:*' })) {
        for (const key of keyBatch) {
          foundKeys.add(key);
        }
      }

      assert.equal(masterChangeDetected, true, 'Master change should have been detected');
      // Should find all keys even though master changed before scan started
      assert.equal(foundKeys.size, 30);
      
      // Verify master actually changed
      const newMaster = sentinel.getMasterNode();
      assert.notEqual(originalMaster?.port, newMaster?.port);
    });
  });
});
