import { strict as assert } from 'node:assert';
import testUtils, { GLOBAL, blockSetImmediate, waitTillBeenCalled } from '../test-utils';
import RedisClient, { RedisClientOptions, RedisClientType } from '.';
import { AbortError, AbortReadError, ClientClosedError, ClientOfflineError, ConnectionTimeoutError, DisconnectsClientError, ErrorReply, MultiErrorReply, TimeoutError, TimeoutReadError, WatchError } from '../errors';
import { defineScript } from '../lua-script';
import { spy } from 'sinon';
import EventEmitter, { once } from 'node:events';
import { MATH_FUNCTION, loadMathFunction } from '../commands/FUNCTION_LOAD.spec';
import { RESP_TYPES } from '../RESP/decoder';
import { BlobStringReply, NumberReply } from '../RESP/types';
import { SortedSetMember } from '../commands/generic-transformers';
import { HASH_EXPIRATION } from '../commands/HEXPIRE';
import { CommandParser } from './parser';
import { RedisSocketOptions } from './socket';
import { StreamingCredentialsProvider } from '../authx';
import { getFreePortNumber } from '@redis/test-utils/lib/proxy/redis-proxy';
import { createClient } from '../../';
import { format } from 'node:url';
import net from 'node:net'

export const SQUARE_SCRIPT = defineScript({
  SCRIPT:
    `local number = redis.call('GET', KEYS[1])
    return number * number`,
  NUMBER_OF_KEYS: 1,
  FIRST_KEY_INDEX: 0,
  parseCommand(parser: CommandParser, key: string) {
    parser.pushKey(key);
  },
  transformReply: undefined as unknown as () => NumberReply
});

describe('Client', () => {
  it('chained withCommandOptions(...).withTypeMapping(...) preserves earlier overrides at dispatch', () => {
    // Regression: `_commandOptionsProxy` used to layer `_commandOptions` via
    // `Object.create(this._commandOptions ?? null)`, which left earlier keys
    // (e.g. `asap`) on the prototype. At dispatch, `{...this._commandOptions, ...}`
    // only iterates *own* enumerable properties, so those inherited keys
    // silently disappeared in the spread.
    const client = RedisClient.create({});
    const proxy = client
      .withCommandOptions({ asap: true })
      .withTypeMapping({ [RESP_TYPES.SIMPLE_STRING]: Buffer });
    type WithOptions = { _commandOptions?: { asap?: boolean; typeMapping?: unknown } };
    const ownKeys = { ...(proxy as unknown as WithOptions)._commandOptions };
    assert.equal(ownKeys.asap, true);
    assert.deepEqual(ownKeys.typeMapping, { [RESP_TYPES.SIMPLE_STRING]: Buffer });
  });

  describe('default commandOptions', () => {
    type WithOptions = { _commandOptions?: { timeout?: number; asap?: boolean } };

    it('applies the 5s default timeout when no commandOptions are passed', () => {
      const client = RedisClient.create({});
      assert.equal((client as unknown as WithOptions)._commandOptions?.timeout, 5000);
    });

    it('merges the default timeout with a partial commandOptions override', () => {
      const client = RedisClient.create({ commandOptions: { asap: true } });
      const opts = (client as unknown as WithOptions)._commandOptions;
      assert.equal(opts?.timeout, 5000);
      assert.equal(opts?.asap, true);
    });

    it('allows opting out of the default timeout with `timeout: undefined`', () => {
      const client = RedisClient.create({ commandOptions: { timeout: undefined } });
      assert.equal((client as unknown as WithOptions)._commandOptions?.timeout, undefined);
    });

    it('preserves the default timeout through withCommandOptions(...)', () => {
      // Regression: `proxy._commandOptions = options` set the override as an own
      // property that shadowed the prototype's merged `_commandOptions`, dropping
      // the default at dispatch. The proxy must merge over the current effective
      // options instead.
      const client = RedisClient.create({});
      const proxy = client.withCommandOptions({ asap: true });
      const opts = (proxy as unknown as WithOptions)._commandOptions;
      assert.equal(opts?.timeout, 5000);
      assert.equal(opts?.asap, true);
    });

    it('lets withCommandOptions(...) opt out of the default timeout', () => {
      const client = RedisClient.create({});
      const proxy = client.withCommandOptions({ timeout: undefined });
      assert.equal((proxy as unknown as WithOptions)._commandOptions?.timeout, undefined);
    });
  });

  it('module/function namespaces resolve to the receiver, not the original', () => {
    // Regression: `attachNamespace` cached the namespace as an own property
    // on the receiver, leaking via the prototype chain into any
    // `withCommandOptions(...)` proxy. The proxy then dispatched module/function
    // commands through the original's `_self`, silently ignoring the override.
    const fakeModule = {
      noop: {
        parseCommand: () => {},
        transformReply: undefined as unknown as () => unknown
      }
    };
    const client = RedisClient.create({ modules: { fakeModule } });
    type WithNamespace = { fakeModule: { _self: unknown } };
    // Force the original to cache its namespace first — pre-fix this is what
    // poisoned every subsequent proxy access.
    const originalNamespace = (client as unknown as WithNamespace).fakeModule;
    assert.equal(originalNamespace._self, client);
    const proxy = client.withCommandOptions({});
    const proxyNamespace = (proxy as unknown as WithNamespace).fakeModule;
    assert.equal(proxyNamespace._self, proxy);
    assert.notEqual(proxyNamespace._self, client);
    // Per-receiver cache: subsequent accesses on the same receiver are stable.
    assert.equal((client as unknown as WithNamespace).fakeModule, originalNamespace);
    assert.equal((proxy as unknown as WithNamespace).fakeModule, proxyNamespace);
  });

  describe('initialization', () => {
    describe('clientSideCache validation', () => {
      const clientSideCacheConfig = { ttl: 0, maxEntries: 0 };

      it('should throw error when clientSideCache is enabled with RESP 2', () => {
        assert.throws(
          () => new RedisClient({
            clientSideCache: clientSideCacheConfig,
            RESP: 2,
          }),
          new Error('Client Side Caching is only supported with RESP3')
        );
      });

      it('should not throw when clientSideCache is enabled with RESP undefined', () => {
        assert.doesNotThrow(() =>
          new RedisClient({
            clientSideCache: clientSideCacheConfig,
          })
        );
      });

      it('should not throw when clientSideCache is enabled with RESP 3', () => {
        assert.doesNotThrow(() =>
          new RedisClient({
            clientSideCache: clientSideCacheConfig,
            RESP: 3,
          })
        );
      });
    });
  });

  describe('parseURL', () => {
    it('redis://user:secret@localhost:6379/0', async () => {
      const result = RedisClient.parseURL('redis://user:secret@localhost:6379/0');
      const expected: RedisClientOptions = {
        socket: {
          host: 'localhost',
          port: 6379,
          tls: false
        },
        username: 'user',
        password: 'secret',
        database: 0,
        credentialsProvider: {
          type: 'async-credentials-provider',
          credentials: async () => ({
            password: 'secret',
            username: 'user'
          })
        }
      };

      // Compare everything except the credentials function
      const { credentialsProvider: _resultCredProvider, ...resultRest } = result;
      const { credentialsProvider: _expectedCredProvider, ...expectedRest } = expected;

      // Compare non-function properties
      assert.deepEqual(resultRest, expectedRest);

      if (result?.credentialsProvider?.type === 'async-credentials-provider'
        && expected?.credentialsProvider?.type === 'async-credentials-provider') {

        // Compare the actual output of the credentials functions
        const resultCreds = await result.credentialsProvider?.credentials();
        const expectedCreds = await expected.credentialsProvider?.credentials();
        assert.deepEqual(resultCreds, expectedCreds);
      } else {
        assert.fail('Credentials provider type mismatch');
      }


    });

    it('rediss://user:secret@localhost:6379/0', async () => {
      const result = RedisClient.parseURL('rediss://user:secret@localhost:6379/0');
      const expected: RedisClientOptions = {
        socket: {
          host: 'localhost',
          port: 6379,
          tls: true
        },
        username: 'user',
        password: 'secret',
        database: 0,
        credentialsProvider: {
          credentials: async () => ({
            password: 'secret',
            username: 'user'
          }),
          type: 'async-credentials-provider'
        }
      };

      // Compare everything except the credentials function
      const { credentialsProvider: resultCredProvider, ...resultRest } = result;
      const { credentialsProvider: expectedCredProvider, ...expectedRest } = expected;

      // Compare non-function properties
      assert.deepEqual(resultRest, expectedRest);
      assert.equal(resultCredProvider?.type, expectedCredProvider?.type);

      if (result?.credentialsProvider?.type === 'async-credentials-provider' &&
        expected?.credentialsProvider?.type === 'async-credentials-provider') {

        // Compare the actual output of the credentials functions
        const resultCreds = await result.credentialsProvider.credentials();
        const expectedCreds = await expected.credentialsProvider.credentials();
        assert.deepEqual(resultCreds, expectedCreds);

      } else {
        assert.fail('Credentials provider type mismatch');
      }

    })

    it('Invalid protocol', () => {
      assert.throws(
        () => RedisClient.parseURL('redi://user:secret@localhost:6379/0'),
        TypeError
      );
    });

    it('Invalid pathname', () => {
      assert.throws(
        () => RedisClient.parseURL('redis://user:secret@localhost:6379/NaN'),
        TypeError
      );
    });

    it('redis://localhost', () => {
      assert.deepEqual(
        RedisClient.parseURL('redis://localhost'),
        {
          socket: {
            host: 'localhost',
            tls: false
          }
        }
      );
    });

    it('DB in URL should be parsed', async () => {
      const client = RedisClient.create({
        url: 'redis://user:secret@localhost:6379/5'
      });

      assert.equal(client?.options?.database, 5);
    });

    describe('should correctly parse IPv6 literals', () => {
      it('redis://[::1]:6379', () => {
        assert.deepEqual(
          RedisClient.parseURL('redis://[::1]:6379'),
          {
            socket: {
              host: '::1',
              port: 6379,
              tls: false
            }
          }
        );
      });

      it('redis://[2001:db8::1]:6379', () => {
        assert.deepEqual(
          RedisClient.parseURL('redis://[2001:db8::1]:6379'),
          {
            socket: {
              host: '2001:db8::1',
              port: 6379,
              tls: false
            }
          }
        );
      });

      it('rediss://[::1]:6379', () => {
        assert.deepEqual(
          RedisClient.parseURL('rediss://[::1]:6379'),
          {
            socket: {
              host: '::1',
              port: 6379,
              tls: true
            }
          }
        );
      });

      it('redis://[::1]', () => {
        assert.deepEqual(
          RedisClient.parseURL('redis://[::1]'),
          {
            socket: {
              host: '::1',
              tls: false
            }
          }
        );
      });

      it('redis://[::1]:6379/5', () => {
        assert.deepEqual(
          RedisClient.parseURL('redis://[::1]:6379/5'),
          {
            database: 5,
            socket: {
              host: '::1',
              port: 6379,
              tls: false,
            }
          }
        );
      });

      it('redis://user:secret@[::1]:6379', async () => {
        const result = RedisClient.parseURL('redis://user:secret@[::1]:6379');
        const expected: RedisClientOptions = {
          socket: {
            host: '::1',
            port: 6379,
            tls: false
          },
          username: 'user',
          password: 'secret',
          credentialsProvider: {
            credentials: async () => ({
              password: 'secret',
              username: 'user'
            }),
            type: 'async-credentials-provider'
          }
        };

        // Compare everything except the credentials function
        const { credentialsProvider: resultCredProvider, ...resultRest } = result;
        const { credentialsProvider: expectedCredProvider, ...expectedRest } = expected;

        // Compare non-function properties
        assert.deepEqual(resultRest, expectedRest);
        assert.equal(resultCredProvider?.type, expectedCredProvider?.type);

        if (result?.credentialsProvider?.type === 'async-credentials-provider' &&
          expected?.credentialsProvider?.type === 'async-credentials-provider') {

          // Compare the actual output of the credentials functions
          const resultCreds = await result.credentialsProvider.credentials();
          const expectedCreds = await expected.credentialsProvider.credentials();
          assert.deepEqual(resultCreds, expectedCreds);

        } else {
          assert.fail('Credentials provider type mismatch');
        }
      });
    });

    describe('unix socket URLs', () => {
      it('unix:///tmp/redis.sock', () => {
        assert.deepEqual(
          RedisClient.parseURL('unix:///tmp/redis.sock'),
          {
            socket: {
              path: '/tmp/redis.sock',
              tls: false
            }
          }
        );
      });

      it('unix:///tmp/redis.sock?db=2', () => {
        assert.deepEqual(
          RedisClient.parseURL('unix:///tmp/redis.sock?db=2'),
          {
            socket: {
              path: '/tmp/redis.sock',
              tls: false
            },
            database: 2
          }
        );
      });

      it('unix://user:secret@/tmp/redis.sock?db=2', async () => {
        const result = RedisClient.parseURL('unix://user:secret@/tmp/redis.sock?db=2');
        const expected: RedisClientOptions = {
          socket: {
            path: '/tmp/redis.sock',
            tls: false
          },
          username: 'user',
          password: 'secret',
          database: 2,
          credentialsProvider: {
            type: 'async-credentials-provider',
            credentials: async () => ({
              username: 'user',
              password: 'secret'
            })
          }
        };

        const { credentialsProvider: _r, ...resultRest } = result;
        const { credentialsProvider: _e, ...expectedRest } = expected;
        assert.deepEqual(resultRest, expectedRest);

        if (result.credentialsProvider?.type === 'async-credentials-provider'
          && expected.credentialsProvider?.type === 'async-credentials-provider') {
          assert.deepEqual(
            await result.credentialsProvider.credentials(),
            await expected.credentialsProvider.credentials()
          );
        } else {
          assert.fail('Credentials provider type mismatch');
        }
      });

      it('percent-encoded path is decoded', () => {
        assert.deepEqual(
          RedisClient.parseURL('unix:///var/run/redis%20test.sock'),
          {
            socket: {
              path: '/var/run/redis test.sock',
              tls: false
            }
          }
        );
      });

      it('missing path is rejected', () => {
        assert.throws(
          () => RedisClient.parseURL('unix://'),
          TypeError
        );
      });

      it('empty path is rejected', () => {
        assert.throws(
          () => RedisClient.parseURL('unix:///'),
          TypeError
        );
      });

      it('invalid db query parameter is rejected', () => {
        assert.throws(
          () => RedisClient.parseURL('unix:///tmp/redis.sock?db=NaN'),
          TypeError
        );
      });
    });
  });

  describe('parseOptions', () => {
    it('should throw error if tls socket option is set to true and the url protocol is "redis:"', () => {
      assert.throws(
        () => RedisClient.parseOptions({
          url: 'redis://localhost',
          socket: {
            tls: true
          }
        }),
        TypeError
      );
    });
    it('should throw error if tls socket option is set to false and the url protocol is "rediss:"', () => {
      assert.throws(
        () => RedisClient.parseOptions({
          url: 'rediss://localhost',
          socket: {
            tls: false
          }
        }),
        TypeError
      );
    });
    it('should not throw when tls socket option and url protocol matches"', () => {
      assert.equal(
        RedisClient.parseOptions({
          url: 'rediss://localhost',
          socket: {
            tls: true
          }
        }).socket.tls,
        true
      );
      assert.equal(
        RedisClient.parseOptions({
          url: 'redis://localhost',
          socket: {
            tls: false
          }
        }).socket.tls,
        false
      );
    });
  });

  describe('authentication', () => {
    testUtils.testWithClient('Client should be authenticated', async client => {
      assert.equal(
        await client.ping(),
        'PONG'
      );
    }, GLOBAL.SERVERS.PASSWORD);

    testUtils.testWithClient('Client can authenticate asynchronously ', async client => {
      assert.equal(
        await client.ping(),
        'PONG'
      );
    }, GLOBAL.SERVERS.ASYNC_BASIC_AUTH);

    testUtils.testWithClient('Client can authenticate using the streaming credentials provider for initial token acquisition',
      async client => {
        assert.equal(
          await client.ping(),
          'PONG'
        );
      }, GLOBAL.SERVERS.STREAMING_AUTH);

    testUtils.testWithClient('should execute AUTH before SELECT', async client => {
      assert.equal(
        (await client.clientInfo()).db,
        2
      );
    }, {
      ...GLOBAL.SERVERS.PASSWORD,
      clientOptions: {
        ...GLOBAL.SERVERS.PASSWORD.clientOptions,
        database: 2
      },
      minimumDockerVersion: [6, 2]
    });
  });

  testUtils.testWithClient('should set connection name', async client => {
    assert.equal(
      await client.clientGetName(),
      'name'
    );
  }, {
    ...GLOBAL.SERVERS.OPEN,
    clientOptions: {
      name: 'name'
    }
  });

  // TODO: fix & uncomment
  // testUtils.testWithClient('connect, ready and end events', async client => {
  //   await Promise.all([
  //     once(client, 'connect'),
  //     once(client, 'ready'),
  //     client.connect()
  //   ]);

  //   await Promise.all([
  //     once(client, 'end'),
  //     client.close()
  //   ]);
  // }, {
  //   ...GLOBAL.SERVERS.OPEN,
  //   disableClientSetup: true
  // });

  describe('sendCommand', () => {
    testUtils.testWithClient('PING', async client => {
      assert.equal(await client.sendCommand(['PING']), 'PONG');
    }, GLOBAL.SERVERS.OPEN);

    testUtils.testWithClient('Unactivated AbortController should not abort', async client => {
      await client.sendCommand(['PING'], {
        abortSignal: new AbortController().signal
      });
    }, GLOBAL.SERVERS.OPEN);

    testUtils.testWithClient('AbortError', async client => {
        await blockSetImmediate(async () => {
          await assert.rejects(client.sendCommand(['PING'], {
            abortSignal: AbortSignal.timeout(5)
          }), AbortError);
        })
    }, GLOBAL.SERVERS.OPEN);

    testUtils.testWithClient('Timeout with custom timeout config', async client => {
      await blockSetImmediate(async () => {
        await assert.rejects(client.sendCommand(['PING'], {
          timeout: 5
        }), TimeoutError);
      })
    }, GLOBAL.SERVERS.OPEN);

    testUtils.testWithCluster('Timeout with custom timeout config (cluster)', async cluster => {
      await blockSetImmediate(async () => {
        await assert.rejects(cluster.sendCommand(undefined, true, ['PING'], {
          timeout: 5
        }), TimeoutError);
      })
    }, GLOBAL.CLUSTERS.OPEN);

    testUtils.testWithClientSentinel('Timeout with custom timeout config (sentinel)', async sentinel => {
      await blockSetImmediate(async () => {
        await assert.rejects(sentinel.sendCommand(true, ['PING'], {
          timeout: 5
        }), TimeoutError);
      })
    }, GLOBAL.CLUSTERS.OPEN);

    testUtils.testWithClient('Timeout with global timeout config', async client => {
      await blockSetImmediate(async () => {
        await assert.rejects(client.ping(), TimeoutError);
        await assert.rejects(client.sendCommand(['PING']), TimeoutError);
      });
    }, {
      ...GLOBAL.SERVERS.OPEN,
      clientOptions: {
        commandOptions: {
          timeout: 5
        }
      }
    });

    testUtils.testWithCluster('Timeout with global timeout config (cluster)', async cluster => {
      await blockSetImmediate(async () => {
        await assert.rejects(cluster.HSET('key', 'foo', 'value'), TimeoutError);
        await assert.rejects(cluster.sendCommand(undefined, true, ['PING']), TimeoutError);
      });
    }, {
      ...GLOBAL.CLUSTERS.OPEN,
      clusterConfiguration: {
        commandOptions: {
          timeout: 5
        }
      }
    });

    testUtils.testWithClientSentinel('Timeout with global timeout config (sentinel)', async sentinel => {
      await blockSetImmediate(async () => {
        await assert.rejects(sentinel.HSET('key', 'foo', 'value'), TimeoutError);
        await assert.rejects(sentinel.sendCommand(true, ['PING']), TimeoutError);
      });
    }, {
      ...GLOBAL.SENTINEL.OPEN,
      clientOptions: {
        commandOptions: {
          timeout: 5
        }
      }
    });

    testUtils.testWithClient('undefined and null should not break the client', async client => {
      await assert.rejects(
        // @ts-expect-error testing invalid inputs
        client.sendCommand([null, undefined]),
        TypeError
      );

      assert.equal(
        await client.ping(),
        'PONG'
      );
    }, GLOBAL.SERVERS.OPEN);
  });

  describe('multi', () => {
    testUtils.testWithClient('simple', async client => {
      assert.deepEqual(
        await client.multi()
          .ping()
          .set('key', 'value')
          .get('key')
          .exec(),
        ['PONG', 'OK', 'value']
      );
    }, GLOBAL.SERVERS.OPEN);

    testUtils.testWithClient('multi sendCommand', async client => {
      assert.deepEqual(
        await client.multi()
          .sendCommand(['SET', 'key', 'value'])
          .sendCommand(['GET', 'key'])
          .exec(),
        ['OK', 'value']
      );
    }, GLOBAL.SERVERS.OPEN);

    // Regression: EXEC was queued without the type mapping, so the replies it
    // carries were decoded as strings and non-UTF-8 bytes were lost.
    testUtils.testWithClient('should apply withTypeMapping to exec() replies', async client => {
      const value = Buffer.from([0x89, 0x50, 0xff, 0xfe, 0x00, 0x01]);
      await client.set('key', value);
      assert.deepEqual(
        await client.withTypeMapping({
          [RESP_TYPES.BLOB_STRING]: Buffer
        }).multi().get('key').exec(),
        [value]
      );
      assert.deepEqual(
        await client.multi().get('key').exec(),
        [value.toString()]
      );
    }, GLOBAL.SERVERS.OPEN);

    testUtils.testWithClient('should apply commandOptions.typeMapping to exec() replies', async client => {
      const value = Buffer.from([0x89, 0x50, 0xff, 0xfe, 0x00, 0x01]);
      await client.set('key', value);
      assert.deepEqual(
        await client.multi().get('key').exec(),
        [value]
      );
    }, {
      ...GLOBAL.SERVERS.OPEN,
      clientOptions: {
        commandOptions: {
          typeMapping: {
            [RESP_TYPES.BLOB_STRING]: Buffer
          }
        }
      }
    });

    testUtils.testWithClient('should reject the whole chain on error', client => {
      return assert.rejects(
        client.multi()
          .ping()
          .addCommand(['INVALID COMMAND'])
          .ping()
          .exec()
      );
    }, GLOBAL.SERVERS.OPEN);

    testUtils.testWithClient('should reject the whole chain upon client disconnect', async client => {
      await client.close();

      return assert.rejects(
        client.multi()
          .ping()
          .set('key', 'value')
          .get('key')
          .exec(),
        ClientClosedError
      );
    }, GLOBAL.SERVERS.OPEN);

    testUtils.testWithClient('with script', async client => {
      assert.deepEqual(
        await client.multi()
          .set('key', '2')
          .square('key')
          .exec(),
        ['OK', 4]
      );
    }, {
      ...GLOBAL.SERVERS.OPEN,
      clientOptions: {
        scripts: {
          square: SQUARE_SCRIPT
        }
      }
    });

    testUtils.testWithClient('WatchError', async client => {
      await client.watch('key');

      const duplicate = await client.duplicate().connect();
      try {
        await client.set(
          'key',
          '1'
        );
      } finally {
        duplicate.destroy();
      }

      await assert.rejects(
        client.multi()
          .decr('key')
          .exec(),
        WatchError
      );
    }, GLOBAL.SERVERS.OPEN);

    testUtils.testWithClient('WatchError when exec is called while reconnecting after WATCH', async client => {
      // Regression: the socket epoch only moves on 'ready', so an exec issued while
      // reconnecting was queued and ran on the new connection without the WATCH.
      await client.watch('key');
      await killClient(client);

      await assert.rejects(
        client.multi()
          .decr('key')
          .exec(),
        WatchError
      );
    }, GLOBAL.SERVERS.OPEN);

    testUtils.testWithClient('WatchError when a handoff moves the client after WATCH', async client => {
      await client.watch('key');

      // Same move as the maintenance handoff in EnterpriseMaintenanceManager.
      const { host, port } = client.options!.socket as { host?: string, port: number };
      client._pause();
      const connection = await client._openHandoffConnection(host ?? 'localhost', port);
      await client._handoff(connection);

      await assert.rejects(
        client.multi()
          .decr('key')
          .exec(),
        WatchError
      );
    }, GLOBAL.SERVERS.OPEN);

    testUtils.testWithClient('should exec after UNWATCH once the client reconnected', async client => {
      await client.watch('key');
      await killClient(client);
      await client.unwatch();

      assert.deepEqual(
        await client.multi()
          .incr('key')
          .exec(),
        [1]
      );
    }, GLOBAL.SERVERS.OPEN);

    testUtils.testWithClient('rejects a MULTI larger than commandsQueueMaxLength without leaving the connection in MULTI (#3502)', async client => {
      const multi = client.multi();
      for (let i = 0; i < 20; i++) {
        multi.set(`key:${i}`, 'value');
      }

      await assert.rejects(multi.exec(), /The queue is full/);

      // Let anything that was admitted reach the server and drain from the queue.
      await new Promise<void>(resolve => { globalThis.setTimeout(resolve, 100); });

      // Before the fix MULTI and part of the batch were written, EXEC was
      // rejected, and the server stayed inside the transaction, so this SET
      // answered 'QUEUED' instead of 'OK'.
      assert.equal(await client.set('key', 'value'), 'OK');
      assert.equal(await client.get('key'), 'value');
      assert.equal(await client.exists('key:0'), 0);
    }, {
      ...GLOBAL.SERVERS.OPEN,
      clientOptions: {
        commandsQueueMaxLength: 10
      }
    });

    testUtils.testWithClient('keeps the WATCH state when an oversized MULTI is rejected (#3502)', async client => {
      await client.watch('key');

      const multi = client.multi();
      for (let i = 0; i < 20; i++) {
        multi.set(`key:${i}`, 'value');
      }

      await assert.rejects(multi.exec(), /The queue is full/);
      assert.equal(client.isWatching, true);

      const duplicate = await client.duplicate().connect();
      try {
        await duplicate.set('key', '1');
      } finally {
        duplicate.destroy();
      }

      await assert.rejects(
        client.multi()
          .get('key')
          .exec(),
        WatchError
      );
    }, {
      ...GLOBAL.SERVERS.OPEN,
      clientOptions: {
        commandsQueueMaxLength: 10
      }
    });

    testUtils.testWithClient('runs a MULTI that exactly fits commandsQueueMaxLength', async client => {
      // MULTI + 3 commands + EXEC = 5 queue slots
      assert.deepEqual(
        await client.multi()
          .set('key', 'value')
          .get('key')
          .ping()
          .exec(),
        ['OK', 'value', 'PONG']
      );
    }, {
      ...GLOBAL.SERVERS.OPEN,
      clientOptions: {
        commandsQueueMaxLength: 5
      }
    });

    describe('queue timeout', () => {
      it('rejects batches queued while the client cannot connect (#3504)', async () => {
        const client = createClient({
          socket: {
            host: '127.0.0.1',
            port: await getFreePortNumber(),
            reconnectStrategy: () => 10
          },
          commandOptions: { timeout: 50 }
        });
        client.on('error', () => {});
        const connecting = client.connect().catch(() => {});

        try {
          await Promise.all([
            assert.rejects(client.ping(), TimeoutError),
            assert.rejects(client.multi().ping().exec(), TimeoutError),
            assert.rejects(client.multi().ping().execAsPipeline(), TimeoutError)
          ]);
        } finally {
          client.destroy();
          await connecting;
        }
      });

      it('marks the WATCH dirty when a queued MULTI times out after the connection dropped', async () => {
        const sockets = new Set<net.Socket>();
        const server = net.createServer(socket => {
          sockets.add(socket);
          socket.on('data', (chunk: Buffer) => {
            socket.write('+OK\r\n'.repeat(countRespCommands(chunk)));
          });
        });
        const port = await getFreePortNumber();
        await once(server.listen(port), 'listening');

        const client = createClient({
          socket: { host: '127.0.0.1', port, reconnectStrategy: () => 500 }
        });
        client.on('error', () => {});

        try {
          await client.connect();
          await client.watch('key');
          assert.equal(client.isWatching, true);

          await blockSetImmediate(async () => {
            const batch = assert.rejects(
              client.withCommandOptions({ timeout: 100 }).multi().ping().exec(),
              TimeoutError
            );
            server.close();
            sockets.forEach(socket => socket.destroy());
            await batch;
          });
          assert.equal(client.isReady, false);

          await assert.rejects(client.withCommandOptions({ timeout: 100 }).multi().ping().exec(), WatchError);
        } finally {
          client.destroy();
          server.close();
        }
      });

      testUtils.testWithClient('per-call timeout cancels the whole batch', async client => {
        const withTimeout = client.withCommandOptions({ timeout: 5 });
        await blockSetImmediate(async () => {
          await assert.rejects(withTimeout.multi().ping().set('key', 'value').exec(), TimeoutError);
          await assert.rejects(withTimeout.multi().ping().set('key', 'value').execAsPipeline(), TimeoutError);
        });

        // Nothing of either batch reached the server, and the connection is not left inside MULTI.
        assert.equal(await client.get('key'), null);
        assert.equal(await client.set('other', 'value'), 'OK');
      }, GLOBAL.SERVERS.OPEN);

      testUtils.testWithClient('client timeout applies to batches', async client => {
        await blockSetImmediate(async () => {
          await assert.rejects(client.multi().ping().exec(), TimeoutError);
          await assert.rejects(client.multi().ping().execAsPipeline(), TimeoutError);
        });
      }, {
        ...GLOBAL.SERVERS.OPEN,
        clientOptions: {
          commandOptions: {
            timeout: 5
          }
        }
      });

      testUtils.testWithClient('abortSignal cancels the whole batch', async client => {
        await blockSetImmediate(async () => {
          await assert.rejects(client.withAbortSignal(AbortSignal.timeout(5)).multi().ping().exec(), AbortError);
          await assert.rejects(client.withAbortSignal(AbortSignal.timeout(5)).multi().ping().execAsPipeline(), AbortError);
        });
        assert.equal(await client.set('key', 'value'), 'OK');
      }, GLOBAL.SERVERS.OPEN);

      testUtils.testWithClient('timeout: undefined keeps a queued batch waiting', async client => {
        const withoutTimeout = client.withCommandOptions({ timeout: undefined });
        let exec: Promise<unknown> | undefined;
        let settled = false;
        await blockSetImmediate(async () => {
          exec = withoutTimeout.multi().ping().exec();
          exec.finally(() => { settled = true; }).catch(() => {});
          await new Promise(resolve => globalThis.setTimeout(resolve, 20));
        });

        assert.equal(settled, false);
        assert.equal(await client.ping(), 'PONG');
        assert.deepEqual(await exec, ['PONG']);
      }, {
        ...GLOBAL.SERVERS.OPEN,
        clientOptions: {
          commandOptions: {
            timeout: 5
          }
        }
      });

      testUtils.testWithClient('does not cancel a batch once it is written', async client => {
        assert.deepEqual(
          await client.withCommandOptions({ timeout: 5 }).multi().ping().blPop('key', 0.05).execAsPipeline(),
          ['PONG', null]
        );
      }, GLOBAL.SERVERS.OPEN);

      testUtils.testWithClient('keeps the WATCH state when a queued MULTI times out', async client => {
        await client.watch('key');

        await blockSetImmediate(async () => {
          await assert.rejects(client.withCommandOptions({ timeout: 5 }).multi().get('key').exec(), TimeoutError);
        });
        assert.equal(client.isWatching, true);

        const duplicate = await client.duplicate().connect();
        try {
          await duplicate.set('key', '1');
        } finally {
          duplicate.destroy();
        }

        await assert.rejects(client.multi().get('key').exec(), WatchError);
      }, GLOBAL.SERVERS.OPEN);

      testUtils.testWithClient('keeps the WATCH state when the signal is already aborted', async client => {
        await client.watch('key');

        await assert.rejects(client.withAbortSignal(AbortSignal.abort()).multi().get('key').exec(), AbortError);
        assert.equal(client.isWatching, true);

        const duplicate = await client.duplicate().connect();
        try {
          await duplicate.set('key', '1');
        } finally {
          duplicate.destroy();
        }

        await assert.rejects(client.multi().get('key').exec(), WatchError);
      }, GLOBAL.SERVERS.OPEN);
    });

    describe('execAsPipeline', () => {
      testUtils.testWithClient('exec(true)', async client => {
        assert.deepEqual(
          await client.multi()
            .ping()
            .exec(true),
          ['PONG']
        );
      }, GLOBAL.SERVERS.OPEN);

      testUtils.testWithClient('empty execAsPipeline', async client => {
        assert.deepEqual(
          await client.multi().execAsPipeline(),
          []
        );
      }, GLOBAL.SERVERS.OPEN);
    });

    testUtils.testWithClient('should remember selected db', async client => {
      await client.multi()
        .select(1)
        .exec();
      await killClient(client);
      assert.equal(
        (await client.clientInfo()).db,
        1
      );
    }, {
      ...GLOBAL.SERVERS.OPEN,
      minimumDockerVersion: [6, 2] // CLIENT INFO
    });

    testUtils.testWithClient('should not remember a db whose SELECT failed in a transaction', async client => {
      // Regression: EXEC returned an error for the out-of-range SELECT, but the
      // client recorded that index anyway, so every reconnect handshake failed.
      // The server ran select(1), so the connection stays on db 1.
      const { databases } = await client.configGet('databases');
      await assert.rejects(
        client.multi()
          .select(1)
          .select(Number(databases))
          .exec(),
        MultiErrorReply
      );
      await killClient(client);
      assert.equal(
        (await client.clientInfo()).db,
        1
      );
    }, {
      ...GLOBAL.SERVERS.OPEN,
      minimumDockerVersion: [6, 2] // CLIENT INFO
    });

    testUtils.testWithClient('should remember a db selected by a raw lowercase Buffer SELECT in a transaction', async client => {
      await client.multi()
        .addCommand([Buffer.from('select'), '2'])
        .exec();
      await killClient(client);
      assert.equal(
        (await client.clientInfo()).db,
        2
      );
    }, {
      ...GLOBAL.SERVERS.OPEN,
      minimumDockerVersion: [6, 2] // CLIENT INFO
    });

    testUtils.testWithClient('should remember selected db when a pipelined command fails', async client => {
      // Regression: the SELECT ran on the server, but the INCR rejected the batch
      // before the client recorded the database, so the reconnect went back to 0.
      // The last of the three SELECTs is out of range, so the server ends on db 1.
      const { databases } = await client.configGet('databases');
      await assert.rejects(
        client.multi()
          .select(2)
          .set('key', 'value')
          .incr('key')
          .select(1)
          .select(Number(databases))
          .execAsPipeline()
      );

      const duplicate = await client.duplicate().connect();
      try {
        await Promise.all([
          once(client, 'error'),
          duplicate.clientKill({
            filter: 'ID',
            id: await client.clientId()
          })
        ]);
      } finally {
        duplicate.destroy();
      }

      assert.equal(
        (await client.clientInfo()).db,
        1
      );
    }, {
      ...GLOBAL.SERVERS.OPEN,
      minimumDockerVersion: [6, 2] // CLIENT INFO
    });

    testUtils.testWithClient('should remember a db selected by a raw lowercase Buffer SELECT in a pipeline', async client => {
      await client.multi()
        .addCommand([Buffer.from('select'), '2'])
        .execAsPipeline();

      const duplicate = await client.duplicate().connect();
      try {
        await Promise.all([
          once(client, 'error'),
          duplicate.clientKill({
            filter: 'ID',
            id: await client.clientId()
          })
        ]);
      } finally {
        duplicate.destroy();
      }

      assert.equal(
        (await client.clientInfo()).db,
        2
      );
    }, {
      ...GLOBAL.SERVERS.OPEN,
      minimumDockerVersion: [6, 2] // CLIENT INFO
    });

    testUtils.testWithClient('should handle error replies (#2665)', async client => {
      await assert.rejects(
        client.multi()
          .set('key', 'value')
          .hGetAll('key')
          .exec(),
        err => {
          assert.ok(err instanceof MultiErrorReply);
          assert.equal(err.replies.length, 2);
          assert.deepEqual(err.errorIndexes, [1]);
          assert.ok(err.replies[1] instanceof ErrorReply);
          // @ts-expect-error its fine
          assert.deepEqual([...err.errors()], [err.replies[1]]);
          return true;
        }
      );
    }, GLOBAL.SERVERS.OPEN);
  });

  testUtils.testWithClient('scripts', async client => {
    const [, reply] = await Promise.all([
      client.set('key', '2'),
      client.square('key')
    ]);

    assert.equal(reply, 4);
  }, {
    ...GLOBAL.SERVERS.OPEN,
    clientOptions: {
      scripts: {
        square: SQUARE_SCRIPT
      }
    }
  });

  describe('read-only scripts', () => {
    testUtils.isVersionGreaterThanHook([7]);

    const READ_ONLY_SQUARE_SCRIPT = defineScript({
      ...SQUARE_SCRIPT,
      IS_READ_ONLY: true
    });

    const options = {
      ...GLOBAL.SERVERS.OPEN,
      clientOptions: {
        scripts: {
          square: READ_ONLY_SQUARE_SCRIPT
        }
      }
    };

    // runs fn as a user that may run EVAL_RO and EVALSHA_RO but not EVAL or EVALSHA,
    // after SCRIPT FLUSH, so the script has to be loaded again
    async function asReadOnlyScriptsUser(
      client: RedisClientType<{}, {}, { square: typeof READ_ONLY_SQUARE_SCRIPT }, 2>,
      fn: (user: typeof client) => Promise<void>
    ) {
      await client.sendCommand([
        'ACL', 'SETUSER', 'read-only-scripts', 'on', '>password', '~*', '+@all', '-eval', '-evalsha'
      ]);
      const user = client.duplicate({
        username: 'read-only-scripts',
        password: 'password'
      });
      await user.connect();

      try {
        await client.set('key', '2');
        await client.scriptFlush();
        await fn(user);
      } finally {
        user.destroy();
        await client.sendCommand(['ACL', 'DELUSER', 'read-only-scripts']);
      }
    }

    testUtils.testWithClient('loads a missing script with EVAL_RO', async client => {
      await asReadOnlyScriptsUser(client, async user => {
        assert.equal(await user.square('key'), 4);
      });
    }, options);

    testUtils.testWithClient('uses EVAL_RO in MULTI', async client => {
      await asReadOnlyScriptsUser(client, async user => {
        assert.deepEqual(await user.multi().square('key').exec(), [4]);
      });
    }, options);
  });

  const module = {
    echo: {
      parseCommand(parser: CommandParser, message: string) {
        parser.push('ECHO', message);
      },
      transformReply: undefined as unknown as () => BlobStringReply
    }
  };

  testUtils.testWithClient('modules', async client => {
    assert.equal(
      await client.module.echo('message'),
      'message'
    );
  }, {
    ...GLOBAL.SERVERS.OPEN,
    clientOptions: {
      modules: {
        module
      }
    }
  });

  testUtils.testWithClient('functions', async client => {
    const [, , reply] = await Promise.all([
      loadMathFunction(client),
      client.set('key', '2'),
      client.math.square('key')
    ]);

    assert.equal(reply, 4);
  }, {
    ...GLOBAL.SERVERS.OPEN,
    minimumDockerVersion: [7, 0],
    clientOptions: {
      functions: {
        math: MATH_FUNCTION.library
      }
    }
  });

  testUtils.testWithClient('duplicate should reuse command options', async client => {
    const duplicate = client.duplicate();

    await duplicate.connect();

    try {
      assert.deepEqual(
        await duplicate.ping(),
        Buffer.from('PONG')
      );
    } finally {
      duplicate.close();
    }
  }, {
    ...GLOBAL.SERVERS.OPEN,
    clientOptions: {
      commandOptions: {
        typeMapping: {
          [RESP_TYPES.SIMPLE_STRING]: Buffer
        }
      }
    },
    disableClientSetup: true,
  });

  describe('duplicate overrides', () => {
    const getCredentials = async ({ options: { credentialsProvider } }: RedisClientType) => {
      assert.ok(credentialsProvider?.type === 'async-credentials-provider');
      return credentialsProvider.credentials();
    };

    it('database replaces the one in the url', () => {
      const duplicate = RedisClient.create({ url: 'redis://localhost:6379/2' }).duplicate({ database: 5 });
      assert.equal(duplicate.options.database, 5);
    });

    it('socket options replace the address in the url', () => {
      const client = RedisClient.create({ url: 'rediss://localhost:6380' });

      assert.deepEqual(
        client.duplicate({ socket: { host: 'replica' } }).options.socket,
        { host: 'replica', port: 6380, tls: true }
      );
      // the rest of the address still comes from the url
      assert.deepEqual(
        client.duplicate({ socket: { connectTimeout: 1000 } }).options.socket,
        { host: 'localhost', port: 6380, tls: true, connectTimeout: 1000 }
      );
    });

    it('a duplicate of a duplicate keeps the address of the url', () => {
      const client = RedisClient.create({ url: 'rediss://redis.example:7000/2' }).duplicate();

      const { socket, database } = client.duplicate({ socket: { connectTimeout: 1000 } }).options;
      assert.deepEqual(socket, { host: 'redis.example', port: 7000, tls: true, connectTimeout: 1000 });
      assert.equal(database, 2);
    });

    it('undefined keeps the value of the url', () => {
      const { socket, database } = RedisClient.create({ url: 'redis://redis.example:7000/2' })
        .duplicate({ socket: undefined, database: undefined }).options;
      assert.deepEqual(socket, { host: 'redis.example', port: 7000, tls: false });
      assert.equal(database, 2);
    });

    it('a host and a unix socket replace each other', () => {
      assert.deepEqual(
        RedisClient.create({ url: 'unix:///tmp/redis.sock' })
          .duplicate({ socket: { host: 'replica', port: 6380 } }).options.socket,
        { host: 'replica', port: 6380, tls: false }
      );
      assert.deepEqual(
        RedisClient.create({ url: 'rediss://localhost:6380' })
          .duplicate({ socket: { path: '/tmp/redis.sock', tls: false } }).options.socket,
        { path: '/tmp/redis.sock', tls: false }
      );
      assert.deepEqual(
        RedisClient.create({ url: 'unix:///tmp/redis.sock' })
          .duplicate({ socket: { connectTimeout: 1000, tls: false } }).options.socket,
        { path: '/tmp/redis.sock', tls: false, connectTimeout: 1000 }
      );
    });

    it('url replaces the one of the client', () => {
      const duplicate = RedisClient.create({ url: 'redis://localhost:6379/2' }).duplicate({
        url: 'redis://replica:6380/5',
        socket: { connectTimeout: 1000 }
      });
      assert.equal(duplicate.options.database, 5);
      assert.deepEqual(
        duplicate.options.socket,
        { host: 'replica', port: 6380, tls: false, connectTimeout: 1000 }
      );
    });

    for (const [name, options] of [
      ['options', { username: 'user', password: 'secret' }],
      ['url', { url: 'redis://user:secret@localhost' }]
    ] as const) {
      it(`username and password replace the ones in the ${name}`, async () => {
        const client = RedisClient.create(options);

        assert.deepEqual(
          await getCredentials(client.duplicate({ username: 'other', password: 'other-secret' })),
          { username: 'other', password: 'other-secret' }
        );
        assert.deepEqual(
          await getCredentials(client.duplicate({ password: 'new-secret' })),
          { username: 'user', password: 'new-secret' }
        );
        assert.deepEqual(
          await getCredentials(client.duplicate({ password: '' })),
          { username: 'user', password: '' }
        );
        assert.deepEqual(
          await getCredentials(client.duplicate()),
          { username: 'user', password: 'secret' }
        );
      });
    }

    testUtils.testWithClient('are used for the connection', async client => {
      await client.sendCommand(['ACL', 'SETUSER', 'duplicate-user', 'on', '>password', '~*', '+@all']);

      const { port } = client.options.socket as { port: number },
        first = await client.duplicate({
          url: `redis://default:any@127.0.0.1:${port}/2`
        }).connect();

      try {
        const second = await first.duplicate({
          username: 'duplicate-user',
          password: 'password',
          database: 5
        }).connect();

        try {
          assert.equal(await second.aclWhoAmI(), 'duplicate-user');
          assert.equal((await second.clientInfo()).db, 5);
        } finally {
          second.destroy();
        }
      } finally {
        first.destroy();
        await client.sendCommand(['ACL', 'DELUSER', 'duplicate-user']);
      }
    }, {
      ...GLOBAL.SERVERS.OPEN,
      minimumDockerVersion: [6, 2]
    });
  });

  async function killClient(
    client: RedisClientType<{}, {}, {}, 2, {}>,
    errorClient: RedisClientType<{}, {}, {}, 2, {}> = client
  ): Promise<void> {
    const onceErrorPromise = once(errorClient, 'error');
    await client.sendCommand(['QUIT']);
    await Promise.all([
      onceErrorPromise,
      assert.rejects(client.ping())
    ]);
  }

  testUtils.testWithClient('should reconnect when socket disconnects', async client => {
    await killClient(client);
    await assert.doesNotReject(client.ping());
  }, GLOBAL.SERVERS.OPEN);

  testUtils.testWithClient('should remember selected db', async client => {
    await client.select(1);
    await killClient(client);
    assert.equal(
      (await client.clientInfo()).db,
      1
    );
  }, {
    ...GLOBAL.SERVERS.OPEN,
    minimumDockerVersion: [6, 2] // CLIENT INFO
  });

  testUtils.testWithClient('should select database zero from the URL over the database option', async client => {
    const socket = client.options.socket as net.TcpSocketConnectOpts;
    const url = format({ protocol: 'redis', hostname: socket.host ?? 'localhost', port: socket.port, pathname: '/0', slashes: true });
    const db0 = await createClient({ url, database: 2, RESP: 2 }).connect();
    try {
      const initial = (await db0.clientInfo()).db;
      await killClient(db0);
      const reconnected = (await db0.clientInfo()).db;
      await db0.select(2);
      await db0.reset();
      const reset = (await db0.clientInfo()).db;
      assert.deepEqual({ initial, reconnected, reset }, { initial: 0, reconnected: 0, reset: 0 });
    } finally {
      db0.destroy();
    }
  }, {
    ...GLOBAL.SERVERS.OPEN,
    minimumDockerVersion: [6, 2] // CLIENT INFO
  });

  testUtils.testWithClient('should select the default database on reset', async client => {
    // Regression: the handshake read #selectedDB before reset() assigned it,
    // so it sent SELECT 1 again right after RESET.
    await client.select(1);
    await client.reset();
    assert.equal(
      (await client.clientInfo()).db,
      0
    );
  }, {
    ...GLOBAL.SERVERS.OPEN,
    minimumDockerVersion: [6, 2] // CLIENT INFO
  });

  testUtils.testWithClient('should keep the default database when a select() is in flight on reset', async client => {
    // SELECT 1 replies before RESET, so select() records 1 after reset() has
    // recorded the default, while the server ends on db 0.
    const select = client.select(1);
    await client.reset();
    await select;
    await killClient(client);
    assert.equal(
      (await client.clientInfo()).db,
      0
    );
  }, {
    ...GLOBAL.SERVERS.OPEN,
    minimumDockerVersion: [6, 2] // CLIENT INFO
  });

  testUtils.testWithClient('should select the database option on reset', async client => {
    await client.select(0);
    await client.reset();
    assert.equal(
      (await client.clientInfo()).db,
      2
    );
  }, {
    ...GLOBAL.SERVERS.OPEN,
    clientOptions: {
      ...GLOBAL.SERVERS.OPEN.clientOptions,
      database: 2
    },
    minimumDockerVersion: [6, 2] // CLIENT INFO
  });

  testUtils.testWithClient('scanIterator', async client => {
    const entries: Array<string> = [],
      keys = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const key = i.toString();
      keys.add(key);
      entries.push(key, '');
    }

    await client.mSet(entries);

    const results = new Set();
    for await (const keys of client.scanIterator()) {
      for (const key of keys) {
        results.add(key);
      }
    }

    assert.deepEqual(keys, results);
  }, GLOBAL.SERVERS.OPEN);

  testUtils.testWithClient('hScanIterator', async client => {
    const hash: Record<string, string> = {};
    for (let i = 0; i < 100; i++) {
      hash[i.toString()] = i.toString();
    }

    await client.hSet('key', hash);

    const results: Record<string, string> = {};
    for await (const entries of client.hScanIterator('key')) {
      for (const { field, value } of entries) {
        results[field] = value;
      }
    }

    assert.deepEqual(hash, results);
  }, GLOBAL.SERVERS.OPEN);

  testUtils.testWithClient('hScanNoValuesIterator', async client => {
    const hash: Record<string, string> = {};
    const expectedFields: Array<string> = [];
    for (let i = 0; i < 100; i++) {
      hash[i.toString()] = i.toString();
      expectedFields.push(i.toString());
    }

    await client.hSet('key', hash);

    const actualFields: Array<string> = [];
    for await (const fields of client.hScanNoValuesIterator('key')) {
      for (const field of fields) {
        actualFields.push(field);
      }
    }

    function sort(a: string, b: string) {
      return Number(a) - Number(b);
    }

    assert.deepEqual(actualFields.sort(sort), expectedFields);
  }, {
    ...GLOBAL.SERVERS.OPEN,
    minimumDockerVersion: [7, 4]
  });

  testUtils.testWithClient('hScanValuesIterator', async client => {
    const hash: Record<string, string> = {};
    const expectedValues: Array<string> = [];
    for (let i = 0; i < 100; i++) {
      hash[i.toString()] = `value${i}`;
      expectedValues.push(`value${i}`);
    }

    await client.hSet('key', hash);

    const actualValues: Array<string> = [];
    for await (const values of client.hScanValuesIterator('key')) {
      for (const value of values) {
        actualValues.push(value);
      }
    }

    function sort(a: string, b: string) {
      return Number(a.slice('value'.length)) - Number(b.slice('value'.length));
    }

    assert.deepEqual(actualValues.sort(sort), expectedValues);
  }, GLOBAL.SERVERS.OPEN);

  testUtils.testWithClient('sScanIterator', async client => {
    const members = new Set<string>();
    for (let i = 0; i < 100; i++) {
      members.add(i.toString());
    }

    await client.sAdd('key', Array.from(members));

    const results = new Set<string>();
    for await (const members of client.sScanIterator('key')) {
      for (const member of members) {
        results.add(member);
      }
    }

    assert.deepEqual(members, results);
  }, GLOBAL.SERVERS.OPEN);

  testUtils.testWithClient('zScanIterator', async client => {
    const members: Array<SortedSetMember> = [],
      map = new Map<string, number>();
    for (let i = 0; i < 100; i++) {
      const member = {
        value: i.toString(),
        score: 1
      };
      map.set(member.value, member.score);
      members.push(member);
    }

    await client.zAdd('key', members);

    const results = new Map<string, number>();
    for await (const members of client.zScanIterator('key')) {
      for (const { value, score } of members) {
        results.set(value, score);
      }
    }

    assert.deepEqual(map, results);
  }, GLOBAL.SERVERS.OPEN);

  testUtils.testWithClient('scan iterators terminate under a Blob String type mapping', async client => {
    // Regression: the iterators compared the reply cursor against the string
    // '0', which a Buffer cursor never equals, so they scanned the keyspace
    // forever. The Sentinel scanIterator already guarded against this.
    const fields: Record<string, string> = {};
    for (let i = 0; i < 100; i++) {
      fields[i.toString()] = i.toString();
    }

    await client.mSet(Object.entries(fields).flat());
    await client.hSet('hash', fields);
    await client.sAdd('set', Object.keys(fields));
    await client.zAdd('zset', Object.keys(fields).map(value => ({ value, score: 1 })));

    const buffers = client.withTypeMapping({
      [RESP_TYPES.BLOB_STRING]: Buffer
    });

    // Bound the page count so an unterminated iterator fails the test instead
    // of hanging it.
    const MAX_PAGES = 200;
    async function drain(name: string, iterator: AsyncIterable<unknown>) {
      let pages = 0;
      for await (const _page of iterator) {
        assert.ok(++pages <= MAX_PAGES, `${name} did not terminate within ${MAX_PAGES} pages`);
      }
    }

    await drain('scanIterator', buffers.scanIterator({ COUNT: 10 }));
    await drain('hScanIterator', buffers.hScanIterator('hash', { COUNT: 10 }));
    await drain('hScanValuesIterator', buffers.hScanValuesIterator('hash', { COUNT: 10 }));
    await drain('sScanIterator', buffers.sScanIterator('set', { COUNT: 10 }));
    await drain('zScanIterator', buffers.zScanIterator('zset', { COUNT: 10 }));
  }, GLOBAL.SERVERS.OPEN);

  describe('PubSub', () => {
    testUtils.testWithClient('should be able to publish and subscribe to messages', async publisher => {
      function assertStringListener(message: string, channel: string) {
        assert.equal(typeof message, 'string');
        assert.equal(typeof channel, 'string');
      }

      function assertBufferListener(message: Buffer, channel: Buffer) {
        assert.ok(message instanceof Buffer);
        assert.ok(channel instanceof Buffer);
      }

      const subscriber = await publisher.duplicate().connect();

      try {
        const channelListener1 = spy(assertBufferListener),
          channelListener2 = spy(assertStringListener),
          patternListener = spy(assertStringListener);

        await Promise.all([
          subscriber.subscribe('channel', channelListener1, true),
          subscriber.subscribe('channel', channelListener2),
          subscriber.pSubscribe('channel*', patternListener)
        ]);
        await Promise.all([
          waitTillBeenCalled(channelListener1),
          waitTillBeenCalled(channelListener2),
          waitTillBeenCalled(patternListener),
          publisher.publish(Buffer.from('channel'), Buffer.from('message'))
        ]);
        assert.ok(channelListener1.calledOnceWithExactly(Buffer.from('message'), Buffer.from('channel')));
        assert.ok(channelListener2.calledOnceWithExactly('message', 'channel'));
        assert.ok(patternListener.calledOnceWithExactly('message', 'channel'));

        await subscriber.unsubscribe('channel', channelListener1, true);
        await Promise.all([
          waitTillBeenCalled(channelListener2),
          waitTillBeenCalled(patternListener),
          publisher.publish('channel', 'message')
        ]);
        assert.ok(channelListener1.calledOnce);
        assert.ok(channelListener2.calledTwice);
        assert.ok(channelListener2.secondCall.calledWithExactly('message', 'channel'));
        assert.ok(patternListener.calledTwice);
        assert.ok(patternListener.secondCall.calledWithExactly('message', 'channel'));
        await subscriber.unsubscribe('channel');
        await Promise.all([
          waitTillBeenCalled(patternListener),
          publisher.publish('channel', 'message')
        ]);
        assert.ok(channelListener1.calledOnce);
        assert.ok(channelListener2.calledTwice);
        assert.ok(patternListener.calledThrice);
        assert.ok(patternListener.thirdCall.calledWithExactly('message', 'channel'));

        await subscriber.pUnsubscribe();
        await publisher.publish('channel', 'message');
        assert.ok(channelListener1.calledOnce);
        assert.ok(channelListener2.calledTwice);
        assert.ok(patternListener.calledThrice);

        // should be able to send commands when unsubsribed from all channels (see #1652)
        await assert.doesNotReject(subscriber.ping());
      } finally {
        subscriber.destroy();
      }
    }, GLOBAL.SERVERS.OPEN);

    for (const resp of [2, 3] as const) {
      testUtils.testWithClient(`argument-less unsubscribe() with an active pattern resolves and keeps replies aligned (RESP${resp})`, async subscriber => {
        await subscriber.subscribe(['ch1', 'ch2'], () => {});
        await subscriber.pSubscribe('pat*', () => {});

        // Argument-less UNSUBSCRIBE while a pattern subscription remains: Redis
        // reports the remaining channel + pattern count, not 0, so a naive `=== 0`
        // completion check never resolves and the eventual confirm gets mismatched
        // to the following command's reply. Two channels vs one pattern keeps the
        // residual asymmetric, so using the wrong subscription type's count is
        // caught too (it would misalign the following replies).
        await assert.doesNotReject(subscriber.unsubscribe());

        // Following commands must receive their own replies (no off-by-one misalignment).
        assert.equal(await subscriber.ping('AAA'), 'AAA');
        assert.equal(await subscriber.ping('BBB'), 'BBB');

        // Leave subscriber mode so the harness teardown (flushAll) is accepted on RESP2.
        await subscriber.pUnsubscribe();
      }, {
        ...GLOBAL.SERVERS.OPEN,
        clientOptions: { ...GLOBAL.SERVERS.OPEN.clientOptions, RESP: resp }
      });

      testUtils.testWithClient(`argument-less pUnsubscribe() with an active channel resolves and keeps replies aligned (RESP${resp})`, async subscriber => {
        await subscriber.subscribe('ch1', () => {});
        await subscriber.pSubscribe(['pat1*', 'pat2*'], () => {});

        // Mirror of the UNSUBSCRIBE case for the PATTERNS branch: an argument-less
        // PUNSUBSCRIBE while a channel subscription remains gets a non-zero remaining
        // count (the channel), so completion must key off the remaining channel count,
        // not 0. One channel vs two patterns keeps the residual asymmetric so using the
        // wrong subscription type's count is caught too.
        await assert.doesNotReject(subscriber.pUnsubscribe());

        assert.equal(await subscriber.ping('AAA'), 'AAA');
        assert.equal(await subscriber.ping('BBB'), 'BBB');

        // Leave subscriber mode so the harness teardown (flushAll) is accepted on RESP2.
        await subscriber.unsubscribe();
      }, {
        ...GLOBAL.SERVERS.OPEN,
        clientOptions: { ...GLOBAL.SERVERS.OPEN.clientOptions, RESP: resp }
      });
    }

    testUtils.testWithClient('should return strings after unsubscribing from all channels (RESP2)', async client => {
      await client.subscribe('channel', () => {});
      await client.unsubscribe('channel');
      assert.equal(await client.echo('after'), 'after');
    }, {
      ...GLOBAL.SERVERS.OPEN,
      clientOptions: { ...GLOBAL.SERVERS.OPEN.clientOptions, RESP: 2 }
    });

    testUtils.testWithClient('should return replies after a rejected subscribe (RESP2)', async client => {
      await client.sendCommand(['ACL', 'SETUSER', 'no-channels', 'on', '>password', '~*', '+@all', 'resetchannels']);
      await client.rPush('list', ['message', 'a', 'b']);
      const duplicate = await client.duplicate({
        username: 'no-channels',
        password: 'password'
      }).connect();

      try {
        // the server rejects the SUBSCRIBE (NOPERM), so the client never enters pub/sub mode
        // and later replies must not go through the RESP2 pub/sub reply handler
        await assert.rejects(duplicate.subscribe('channel', () => {}));
        assert.equal(await duplicate.echo('after'), 'after');
        assert.deepEqual(await duplicate.lRange('list', 0, -1), ['message', 'a', 'b']);
      } finally {
        duplicate.destroy();
        await client.sendCommand(['ACL', 'DELUSER', 'no-channels']);
      }
    }, {
      ...GLOBAL.SERVERS.OPEN,
      clientOptions: { ...GLOBAL.SERVERS.OPEN.clientOptions, RESP: 2 }
    });

    testUtils.testWithClient('should be able to monitor after unsubscribing and resetting together (RESP2)', async client => {
      const duplicate = await client.duplicate().connect(),
        listener = spy(message => assert.equal(typeof message, 'string'));

      try {
        await duplicate.subscribe('channel', () => {});
        await Promise.all([
          duplicate.unsubscribe('channel'),
          duplicate.reset()
        ]);
        await duplicate.monitor(listener);
        await Promise.all([
          waitTillBeenCalled(listener),
          client.ping()
        ]);
      } finally {
        duplicate.destroy();
      }
    }, {
      ...GLOBAL.SERVERS.OPEN,
      clientOptions: { ...GLOBAL.SERVERS.OPEN.clientOptions, RESP: 2 }
    });

    testUtils.testWithClient('should resubscribe', async publisher => {
      const subscriber = await publisher.duplicate().connect();

      try {
        // The forced reconnect below can emit `error` more than once
        // (e.g. SocketClosedUnexpectedlyError followed by a transient
        // ECONNREFUSED while the server tears the connection down). A
        // permanent listener swallows the extras so they never surface as
        // uncaught; a one-shot promise gate lets us still await the first
        // error deterministically.
        let resolveFirstError!: () => void;
        const firstError = new Promise<void>(resolve => {
          resolveFirstError = resolve;
        });
        subscriber.on('error', () => resolveFirstError());

        const channelListener = spy();
        await subscriber.subscribe('channel', channelListener);

        const patternListener = spy();
        await subscriber.pSubscribe('channe*', patternListener);

        await Promise.all([
          firstError,
          publisher.clientKill({
            filter: 'SKIPME',
            skipMe: true
          })
        ]);

        await once(subscriber, 'ready');

        await Promise.all([
          waitTillBeenCalled(channelListener),
          waitTillBeenCalled(patternListener),
          publisher.publish('channel', 'message')
        ]);
      } finally {
        subscriber.destroy();
      }
    }, GLOBAL.SERVERS.OPEN);

    testUtils.testWithClient('should not fail when message arrives right after subscribe', async publisher => {
      const subscriber = await publisher.duplicate().connect();

      try {
        await assert.doesNotReject(Promise.all([
          subscriber.subscribe('channel', () => {
            // noop
          }),
          publisher.publish('channel', 'message')
        ]));
      } finally {
        subscriber.destroy();
      }
    }, GLOBAL.SERVERS.OPEN);

    for (const resp of [2, 3] as const) {
      testUtils.testWithClient(`should keep delivering messages after a listener throws (RESP${resp})`, async publisher => {
        const subscriber = await publisher.duplicate().connect(),
          listenerError = new Error('listener error'),
          errors: Array<unknown> = [],
          listener = spy((message: string) => {
            if (message === '1') throw listenerError;
          });
        subscriber.on('error', err => errors.push(err));

        try {
          await subscriber.subscribe('channel', listener);
          // published in one pipeline, the first three messages reach the subscriber in one chunk
          await Promise.all(['1', '2', '3'].map(message => publisher.publish('channel', message)));
          await publisher.publish('channel', '4');
          await subscriber.ping();

          assert.deepEqual(listener.args.map(([message]) => message), ['1', '2', '3', '4']);
          assert.deepEqual(errors, [listenerError]);
        } finally {
          subscriber.destroy();
        }
      }, {
        ...GLOBAL.SERVERS.OPEN,
        clientOptions: { ...GLOBAL.SERVERS.OPEN.clientOptions, RESP: resp }
      });
    }

    testUtils.testWithClient('should keep replies matched to their commands when a listener throws', async client => {
      await client.mSet({ k1: 'v1', k2: 'v2', k3: 'v3', k4: 'v4' });
      const duplicate = await client.duplicate().connect(),
        listenerError = new Error('listener error');

      try {
        await duplicate.subscribe('channel', () => {
          throw listenerError;
        });
        // the message and the two replies after it arrive in one chunk
        const errorEvent = once(duplicate, 'error'),
          replies = Promise.all([
            duplicate.publish('channel', 'message'),
            duplicate.get('k1'),
            duplicate.get('k2')
          ]);
        assert.deepEqual(await errorEvent, [listenerError]);

        const laterReplies = Promise.all([duplicate.get('k3'), duplicate.get('k4')]);
        assert.deepEqual(await replies, [1, 'v1', 'v2']);
        assert.deepEqual(await laterReplies, ['v3', 'v4']);
      } finally {
        duplicate.destroy();
      }
    }, GLOBAL.SERVERS.OPEN);

    testUtils.testWithClient('should be able to quit in PubSub mode', async client => {
      await client.subscribe('channel', () => {
        // noop
      });

      await assert.doesNotReject(client.quit());

      assert.equal(client.isOpen, false);
    }, GLOBAL.SERVERS.OPEN);

    testUtils.testWithClientIfVersionWithinRange([[8, 8], 'LATEST'],
      'should receive hash field subkey notifications',
      async client => {
        const subscriber = await client.duplicate().connect();
        try {
          const previousNotifyConfig =
            (await client.configGet('notify-keyspace-events'))['notify-keyspace-events'];
          await client.configSet('notify-keyspace-events', 'STIVh');

          try {
            const HASH_KEY = 'skn:hash';
            const FIELD = 'field-alpha';
            const HEXPIRE_CHANNEL = '__subkeyevent@0__:hexpire';
            const EXPIRED_CHANNEL = '__subkeyevent@0__:hexpired';
            const SUBKEYSPACEITEM_CHANNEL = `__subkeyspaceitem@0__:${HASH_KEY}\n${FIELD}`;
            const SUBKEYSPACEEVENT_HEXPIRE_CHANNEL = `__subkeyspaceevent@0__:hexpire|${HASH_KEY}`;
            const SUBKEYSPACEEVENT_EXPIRED_CHANNEL = `__subkeyspaceevent@0__:hexpired|${HASH_KEY}`;
            const SUBKEYEVENT_PAYLOAD = '8:skn:hash|11:field-alpha';
            const SUBKEYSPACEEVENT_PAYLOAD = '11:field-alpha';

            await client.del(HASH_KEY);

            const expected = new Map<string, Set<string>>([
              [HEXPIRE_CHANNEL, new Set([SUBKEYEVENT_PAYLOAD])],
              [EXPIRED_CHANNEL, new Set([SUBKEYEVENT_PAYLOAD])],
              [SUBKEYSPACEITEM_CHANNEL, new Set(['hexpire', 'hexpired'])],
              [SUBKEYSPACEEVENT_HEXPIRE_CHANNEL, new Set([SUBKEYSPACEEVENT_PAYLOAD])],
              [SUBKEYSPACEEVENT_EXPIRED_CHANNEL, new Set([SUBKEYSPACEEVENT_PAYLOAD])]
            ]);
            const received = new Map<string, Set<string>>();
            let totalExpected = 0;
            expected.forEach(s => totalExpected += s.size);
            let totalReceived = 0;

            let resolveAll!: () => void;
            let rejectAll!: (err: Error) => void;
            const allReceived = new Promise<void>((resolve, reject) => {
              resolveAll = resolve;
              rejectAll = reject;
            });
            const timer = setTimeout(
              () => rejectAll(new Error('Timed out waiting for hash subkey notifications')),
              10_000
            );

            const listener = (message: string, channel: string) => {
              const expectedForChannel = expected.get(channel);
              if (!expectedForChannel || !expectedForChannel.has(message)) return;
              let bucket = received.get(channel);
              if (!bucket) {
                bucket = new Set();
                received.set(channel, bucket);
              }
              if (bucket.has(message)) return;
              bucket.add(message);
              totalReceived++;
              if (totalReceived === totalExpected) {
                clearTimeout(timer);
                resolveAll();
              }
            };

            await Promise.all([
              subscriber.subscribe(HEXPIRE_CHANNEL, listener),
              subscriber.subscribe(EXPIRED_CHANNEL, listener),
              subscriber.subscribe(SUBKEYSPACEITEM_CHANNEL, listener),
              subscriber.subscribe(SUBKEYSPACEEVENT_HEXPIRE_CHANNEL, listener),
              subscriber.subscribe(SUBKEYSPACEEVENT_EXPIRED_CHANNEL, listener)
            ]);

            await client.hSet(HASH_KEY, FIELD, 'value');
            assert.deepEqual(
              await client.hpExpire(HASH_KEY, [FIELD], 50),
              [HASH_EXPIRATION.UPDATED]
            );

            await allReceived;

            for (const [channel, payloads] of expected) {
              assert.deepEqual(received.get(channel), payloads, `mismatch on ${channel}`);
            }
          } finally {
            await client.configSet('notify-keyspace-events', previousNotifyConfig);
          }
        } finally {
          subscriber.destroy();
        }
      }, GLOBAL.SERVERS.OPEN);
  });

  testUtils.testWithClient('ConnectionTimeoutError', async client => {
    const promise = assert.rejects(client.connect(), ConnectionTimeoutError),
      start = process.hrtime.bigint();

    // Block the event loop for well over `connectTimeout` so the underlying
    // socket's idle timer is guaranteed to have expired by the time the
    // event loop runs again. With a 1ms block and a 1ms timeout the two race
    // and on a fast host the TCP `connect` event can be processed before the
    // timeout callback, leaving the test with a successful connection.
    while (process.hrtime.bigint() - start < 50_000_000) {
      // block the event loop for 50ms, to make sure the connection will timeout
    }

    await promise;
  }, {
    ...GLOBAL.SERVERS.OPEN,
    clientOptions: {
      socket: {
        connectTimeout: 1
      }
    },
    disableClientSetup: true
  });

  testUtils.testWithClient('client.quit', async client => {
    await client.connect();

    const pingPromise = client.ping(),
      quitPromise = client.quit();
    assert.equal(client.isOpen, false);

    const [ping, quit] = await Promise.all([
      pingPromise,
      quitPromise,
      assert.rejects(client.ping(), ClientClosedError)
    ]);

    assert.equal(ping, 'PONG');
    assert.equal(quit, 'OK');
  }, {
    ...GLOBAL.SERVERS.OPEN,
    disableClientSetup: true
  });

  testUtils.testWithClient('client.disconnect', async client => {
    const pingPromise = client.ping(),
      disconnectPromise = client.disconnect();
    assert.equal(client.isOpen, false);
    await Promise.all([
      assert.rejects(pingPromise, DisconnectsClientError),
      assert.doesNotReject(disconnectPromise),
      assert.rejects(client.ping(), ClientClosedError)
    ]);
  }, GLOBAL.SERVERS.OPEN);

  testUtils.testWithClient('client.destroy tells whether each rejected command was sent', async client => {
    const sent = client.blPop('key', 0);
    await new Promise(resolve => setImmediate(resolve));
    const unsent = client.ping();

    client.destroy();

    await Promise.all([
      assert.rejects(sent, (err: unknown) => err instanceof DisconnectsClientError && err.sent),
      assert.rejects(unsent, (err: unknown) => err instanceof DisconnectsClientError && !err.sent)
    ]);
  }, GLOBAL.SERVERS.OPEN);

  testUtils.testWithClient('should be able to connect after disconnect (see #1801)', async client => {
    await client.disconnect();
    await client.connect();
  }, GLOBAL.SERVERS.OPEN);

  testUtils.testWithClient('should be able to use ref and unref', client => {
    client.unref();
    client.ref();
  }, GLOBAL.SERVERS.OPEN);

  testUtils.testWithClient('pingInterval', async client => {
    assert.deepEqual(
      await once(client, 'ping-interval'),
      ['PONG']
    );
  }, {
    ...GLOBAL.SERVERS.OPEN,
    clientOptions: {
      pingInterval: 1
    }
  });

  testUtils.testWithClient('should reject commands in connect phase when `disableOfflineQueue`', async client => {
    const connectPromise = client.connect();
    await assert.rejects(
      client.ping(),
      ClientOfflineError
    );
    await connectPromise;
    await client.disconnect();
  }, {
    ...GLOBAL.SERVERS.OPEN,
    clientOptions: {
      disableOfflineQueue: true
    },
    disableClientSetup: true
  });

  it('should reject batches while reconnecting when `disableOfflineQueue`', async () => {
    const sockets = new Set<net.Socket>();
    const server = net.createServer(socket => {
      sockets.add(socket);
      socket.on('data', (chunk: Buffer) => {
        socket.write('+OK\r\n'.repeat(countRespCommands(chunk)));
      });
    });
    const port = await getFreePortNumber();
    await once(server.listen(port), 'listening');

    const client = createClient({
      disableOfflineQueue: true,
      socket: { host: '127.0.0.1', port, reconnectStrategy: () => 500 }
    });
    client.on('error', () => {});

    try {
      await client.connect();
      await client.watch('key');

      // wait for the dropped connection and the refused reconnect: the client now backs off for 500 ms
      server.close();
      sockets.forEach(socket => socket.destroy());
      await once(client, 'error');
      await once(client, 'error');
      assert.equal(client.isReady, false);

      await Promise.all([
        assert.rejects(client.multi().ping().exec(), ClientOfflineError),
        assert.rejects(client.multi().ping().execAsPipeline(), ClientOfflineError)
      ]);

      // the rejected EXEC must not use up the WATCH that the reconnect invalidated
      server.listen(port);
      await once(client, 'ready');
      await assert.rejects(client.multi().ping().exec(), WatchError);
      assert.deepEqual(await client.multi().ping().execAsPipeline(), ['OK']);
    } finally {
      client.destroy();
      server.close();
    }
  });

  describe('writing to the socket', () => {
    // Long names make each SSUBSCRIBE big, so the batch fills the socket buffer many times
    const channels = Array.from({ length: 2000 }, (_, i) => `${'channel'.repeat(20)}${i}`);

    testUtils.testWithClient('sends commands that do not fit in the socket buffer', async client => {
      const value = 'a'.repeat(1024);
      const replies = await Promise.all(
        Array.from({ length: 1000 }, (_, i) => client.set(`key${i}`, value))
      );
      assert.deepEqual(replies, Array(1000).fill('OK'));
    }, GLOBAL.SERVERS.OPEN);

    testUtils.testWithClient('resubscribes sharded channels that do not fit in the socket buffer', async publisher => {
      const subscriber = await publisher.duplicate().connect();

      try {
        // the forced reconnect can emit `error` more than once, see "should resubscribe"
        let resolveFirstError!: () => void;
        const firstError = new Promise<void>(resolve => {
          resolveFirstError = resolve;
        });
        subscriber.on('error', () => resolveFirstError());

        await subscriber.sSubscribe(channels, () => {});

        await Promise.all([
          firstError,
          publisher.clientKill({
            filter: 'SKIPME',
            skipMe: true
          })
        ]);

        // the socket is ready only once every SSUBSCRIBE has a reply
        await once(subscriber, 'ready');
        assert.equal((await publisher.pubSubShardChannels()).length, channels.length);
      } finally {
        subscriber.destroy();
      }
    }, GLOBAL.SERVERS.OPEN);

    it('does not send a command before the handshake', async () => {
      let written = '';
      const server = net.createServer(socket => {
        socket.on('data', (chunk: Buffer) => {
          written += chunk.toString();
          socket.write('+OK\r\n'.repeat(countRespCommands(chunk)));
        });
      });
      const port = await getFreePortNumber();
      await once(server.listen(port), 'listening');

      let releaseCredentials!: () => void;
      const credentialsReleased = new Promise<void>(resolve => {
        releaseCredentials = resolve;
      });
      const client = createClient({
        socket: { host: '127.0.0.1', port },
        credentialsProvider: {
          type: 'async-credentials-provider',
          credentials: async () => {
            await credentialsReleased;
            return { username: 'user', password: 'secret' };
          }
        }
      });

      try {
        const connected = client.connect();
        // the TCP connection is up, and the handshake waits for the credentials
        await once(client, 'connect');
        const ping = client.ping();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(written, '');

        releaseCredentials();
        await connected;
        assert.equal(await ping, 'OK');
        assert.ok(written.indexOf('HELLO') !== -1);
        assert.ok(written.indexOf('HELLO') < written.indexOf('PING'));
      } finally {
        client.destroy();
        server.close();
      }
    });

    const USERNAME_WITHOUT_PASSWORD: Array<[string, Pick<RedisClientOptions, 'username' | 'credentialsProvider'>]> = [
      ['the options', { username: 'user' }],
      ['a streaming credentials provider', {
        credentialsProvider: {
          type: 'streaming-credentials-provider',
          subscribe: async () => [{ username: 'user' }, { dispose: () => {} }],
          onReAuthenticationError: () => {}
        }
      }]
    ];

    for (const RESP of [2, 3] as const) {
      for (const [source, credentials] of USERNAME_WITHOUT_PASSWORD) {
        it(`authenticates a username without a password from ${source} (RESP${RESP})`, async () => {
          let written = '';
          const server = net.createServer(socket => {
            socket.on('data', (chunk: Buffer) => {
              written += chunk.toString();
              socket.write('+OK\r\n'.repeat(countRespCommands(chunk)));
            });
          });
          const port = await getFreePortNumber();
          await once(server.listen(port), 'listening');

          const client = createClient({
            ...credentials,
            RESP,
            socket: { host: '127.0.0.1', port }
          });

          try {
            await client.connect();
            assert.ok(written.includes('$4\r\nAUTH\r\n$4\r\nuser\r\n$0\r\n\r\n'));
          } finally {
            client.destroy();
            server.close();
          }
        });
      }
    }

    testUtils.testWithClient('sends commands queued while paused once unpaused', async client => {
      client._pause();
      let settled = false;
      const ping = client.ping().finally(() => {
        settled = true;
      });
      await new Promise<void>(resolve => { globalThis.setTimeout(resolve, 10); });
      assert.equal(settled, false);

      client._unpause();
      assert.equal(await ping, 'PONG');
    }, GLOBAL.SERVERS.OPEN);
  });

  describe('MONITOR', () => {
    testUtils.testWithClient('should be able to monitor commands', async client => {
      const duplicate = await client.duplicate().connect(),
        listener = spy(message => assert.equal(typeof message, 'string'));
      await duplicate.monitor(listener);

      try {
        await Promise.all([
          waitTillBeenCalled(listener),
          client.ping()
        ]);
      } finally {
        duplicate.destroy();
      }
    }, GLOBAL.SERVERS.OPEN);

    testUtils.testWithClient('should keep monitoring after reconnection', async client => {
      const duplicate = await client.duplicate().connect(),
        listener = spy(message => assert.equal(typeof message, 'string'));
      await duplicate.monitor(listener);

      try {
        await Promise.all([
          once(duplicate, 'error'),
          client.clientKill({
            filter: 'SKIPME',
            skipMe: true
          })
        ]);

        await once(duplicate, 'ready');

        await Promise.all([
          waitTillBeenCalled(listener),
          client.ping()
        ]);
      } finally {
        duplicate.destroy();
      }
    }, GLOBAL.SERVERS.OPEN);

    testUtils.testWithClient('should be able to go back to "normal mode"', async client => {
      await Promise.all([
        client.monitor(() => { }),
        client.reset()
      ]);
      await assert.doesNotReject(client.ping());
    }, GLOBAL.SERVERS.OPEN);

    testUtils.testWithClient('should respect type mapping', async client => {
      const duplicate = await client.duplicate().connect(),
        listener = spy(message => assert.ok(message instanceof Buffer));
      await duplicate.withTypeMapping({
        [RESP_TYPES.SIMPLE_STRING]: Buffer
      }).monitor(listener);

      try {
        await Promise.all([
          waitTillBeenCalled(listener),
          client.ping()
        ]);
      } finally {
        duplicate.destroy();
      }
    }, GLOBAL.SERVERS.OPEN);
  });

  describe('withCommandOptions / withTypeMapping dispatch', () => {
    testUtils.testWithClient('withTypeMapping override reaches raw sendCommand', async client => {
      // Regression for `client/index.ts:1253` (`this._self._commandOptions` →
      // `this._commandOptions`): without this fix, the proxy's `withTypeMapping`
      // override was silently ignored at `sendCommand` dispatch.
      const typed = client.withTypeMapping({
        [RESP_TYPES.SIMPLE_STRING]: Buffer
      });
      const resp = await typed.sendCommand(['PING']);
      assert.deepEqual(resp, Buffer.from('PONG'));
    }, GLOBAL.SERVERS.OPEN);

    testUtils.testWithClient('withTypeMapping override reaches typed commands', async client => {
      const typed = client.withTypeMapping({
        [RESP_TYPES.SIMPLE_STRING]: Buffer
      });
      const resp = await typed.ping();
      assert.deepEqual(resp, Buffer.from('PONG'));
    }, GLOBAL.SERVERS.OPEN);

    testUtils.testWithClient('withCommandOptions full override reaches typed commands', async client => {
      // The `withCommandOptions` (full replace) path went through the same
      // proxy-dispatch fix; covered separately from `withTypeMapping` because
      // the two helpers store overrides differently on the proxy.
      const proxy = client.withCommandOptions({
        typeMapping: { [RESP_TYPES.SIMPLE_STRING]: Buffer }
      });
      const resp = await proxy.ping();
      assert.deepEqual(resp, Buffer.from('PONG'));
    }, GLOBAL.SERVERS.OPEN);
  });

  describe('a reply the decoder cannot parse', () => {
    it('rejects the pending command and reconnects instead of shifting later replies', async () => {
      let connections = 0,
        corruptNextReply = false;
      const server = net.createServer(socket => {
        connections++;
        socket.on('data', (chunk: Buffer) => {
          // "D" is not a RESP type, like a byte corrupted in transit
          const prefix = corruptNextReply ? 'D' : '';
          corruptNextReply = false;
          socket.write(prefix + '+OK\r\n'.repeat(countRespCommands(chunk)));
        });
      });
      const port = await getFreePortNumber();
      await once(server.listen(port), 'listening');

      const client = createClient({
        socket: { host: '127.0.0.1', port }
      });
      client.on('error', () => {});

      try {
        await client.connect();

        corruptNextReply = true;
        const first = client.ping();
        await once(client, 'error');
        const second = client.ping();

        await assert.rejects(first, /Unknown RESP type 68 "D"/);
        assert.equal(await second, 'OK');
        assert.equal(connections, 2);
      } finally {
        client.destroy();
        server.close();
      }
    });
  });

  describe("socket errors during handshake", () => {

    it("should re-emit terminated from the socket", async () => {
      const client = createClient({
        socket: {
          host: "error",
          connectTimeout: 1,
          reconnectStrategy: false
        }
      });
      client.on("error", () => {});

      const terminated = new Promise<Error>(resolve => {
        client.once("terminated", resolve);
      });
      await assert.rejects(client.connect());

      const cause = await terminated;
      assert.ok(cause instanceof Error);
      client.destroy();
    });

    it("should successfully connect when server accepts connection immediately", async () => {
      const { log, client, teardown } = await setup({}, 0);
      await client.connect();
      assert.deepEqual(["connect", "ready"], log);
      teardown();
    });

    it("should reconnect after multiple connection drops during handshake", async () => {
      const { log, client, teardown } = await setup({}, 2);
      await client.connect();

      // Some environments emit duplicate consecutive `error` events per dropped
      // socket during handshake. Normalize those duplicates before asserting
      // the reconnect sequence.
      const normalized = log.filter((event, index) => {
        return !(event === "error" && log[index - 1] === "error");
      });

      assert.deepEqual(
        [
          "connect",
          "error",
          "reconnecting",
          "connect",
          "error",
          "reconnecting",
          "connect",
          "ready",
        ],
        normalized,
      );
      teardown();
    });

    async function setup(
      socketOptions: Partial<RedisSocketOptions>,
      dropCount: number,
    ) {
      const port = await getFreePortNumber();
      const server = setupMockServer(dropCount);
      const options = {
        ...{
          socket: {
            host: "localhost",
            port,
          },
          ...socketOptions,
        },
      };
      const client = createClient(options);
      const log = setupLog(client);
      await once(server.listen(port), "listening");
      return {
        log,
        client,
        server,
        teardown: async function () {
          client.destroy();
          server.close();
        },
      };
    }

    function setupLog(client: EventEmitter): string[] {
      const log: string[] = [];
      client.on("connect", () => log.push("connect"));
      client.on("ready", () => log.push("ready"));
      client.on("reconnecting", () => log.push("reconnecting"));
      client.on("error", () => log.push("error"));
      return log;
    }

    // Create a TCP server that accepts connections but immediately drops them <dropImmediately> times.
    // For accepted connections, reply with one `+OK` per incoming RESP command.
    function setupMockServer(dropImmediately: number) {
      const server = net.createServer((socket) => {
        socket.on("data", (chunk: Buffer) => {
          if (dropImmediately > 0) {
            dropImmediately--;
            socket.destroy();
            return;
          }

          const commands = countRespCommands(chunk);
          if (commands > 0) {
            socket.write("+OK\r\n".repeat(commands));
          }
        });
      });
      return server;
    }

  });

  describe('close', () => {
    it('disposes the credentials subscription when the command queue is empty', async () => {
      const server = net.createServer(socket => {
        socket.on('data', (chunk: Buffer) => {
          socket.write('+OK\r\n'.repeat(countRespCommands(chunk)));
        });
      });
      const port = await getFreePortNumber();
      await once(server.listen(port), 'listening');

      let disposed = false;
      const client = createClient({
        socket: {
          host: 'localhost',
          port
        },
        credentialsProvider: {
          type: 'streaming-credentials-provider',
          subscribe: async () => [
            { password: 'password' },
            { dispose: () => { disposed = true; } }
          ],
          onReAuthenticationError: () => {}
        }
      });

      await client.connect();
      await client.close();

      assert.equal(disposed, true);

      server.close();
    });

    // A blocking command keeps the queue from draining, so close() waits; a concurrent
    // destroy() force-kills the socket, and close() must settle instead of hanging forever
    // on a `data` event a destroyed socket never delivers.
    testUtils.testWithClient('settles when a concurrent destroy() force-kills the draining socket', async client => {
      const blocked = client.blPop('close-destroy-block-key', 0).then(() => 'resolved', () => 'rejected');
      await new Promise<void>(resolve => { globalThis.setTimeout(resolve, 50); }); // let BLPOP reach the wire

      const closing = client.close();
      client.destroy();

      await closing; // hangs (test times out) if close() never settles
      assert.equal(await blocked, 'rejected');
    }, GLOBAL.SERVERS.OPEN);
  });

  describe('streaming credentials subscription', () => {
    async function listen() {
      const sockets = new Set<net.Socket>();
      const server = net.createServer(socket => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('data', (chunk: Buffer) => {
          socket.write('+OK\r\n'.repeat(countRespCommands(chunk)));
        });
      });
      const port = await getFreePortNumber();
      await once(server.listen(port), 'listening');
      return { server, sockets, port };
    }

    // Like @redis/entraid's provider, holds each listener until its subscription is disposed
    function provider(listeners: Set<unknown>, { beforeResolve, onDispose }: {
      beforeResolve?: () => Promise<void>;
      onDispose?: () => void;
    } = {}): StreamingCredentialsProvider {
      return {
        type: 'streaming-credentials-provider',
        subscribe: async listener => {
          await beforeResolve?.();
          listeners.add(listener);
          return [
            { password: 'password' },
            {
              dispose: () => {
                listeners.delete(listener);
                onDispose?.();
              }
            }
          ];
        },
        onReAuthenticationError: () => {}
      };
    }

    // Keeps subscribe() pending, as a slow token fetch would, until release()
    function pendingSubscribe() {
      let subscribing!: () => void,
        release!: () => void;
      const subscribed = new Promise<void>(resolve => { subscribing = resolve; }),
        released = new Promise<void>(resolve => { release = resolve; });
      return {
        subscribed,
        release,
        beforeResolve: () => {
          subscribing();
          return released;
        }
      };
    }

    for (const RESP of [2, 3] as const) {
      it(`keeps one subscription across reconnects and releases it on destroy() (RESP${RESP})`, async () => {
        const { server, sockets, port } = await listen();
        const listeners = new Set<unknown>();
        // a provider left without listeners stops its token manager (as @redis/entraid's does)
        let emptied = 0;
        const client = createClient({
          socket: {
            host: 'localhost',
            port
          },
          RESP,
          credentialsProvider: provider(listeners, {
            onDispose: () => { if (listeners.size === 0) emptied++; }
          })
        }).on('error', () => {});

        await client.connect();
        try {
          for (let i = 0; i < 3; i++) {
            // not once(client, 'ready'), which rejects on the error each dropped connection emits first
            const ready = new Promise(resolve => client.once('ready', resolve));
            sockets.forEach(socket => socket.destroy());
            await ready;
            assert.equal(listeners.size, 1);
            assert.equal(emptied, 0);
          }
        } finally {
          client.destroy();
          server.close();
        }

        assert.equal(listeners.size, 0);
      });
    }

    for (const shutdown of ['close', 'destroy'] as const) {
      it(`disposes a subscription that resolves after ${shutdown}()`, async () => {
        const { server, port } = await listen();
        const listeners = new Set<unknown>();
        const pending = pendingSubscribe();
        const client = createClient({
          socket: {
            host: 'localhost',
            port
          },
          credentialsProvider: provider(listeners, pending)
        }).on('error', () => {});

        const connecting = client.connect().catch(() => {}); // the shutdown aborts the handshake
        await pending.subscribed;
        await client[shutdown]();
        pending.release();
        await connecting;
        await new Promise<void>(resolve => setImmediate(resolve)); // let the handshake resume after subscribe()
        server.close();

        assert.equal(listeners.size, 0);
      });
    }

    it('disposes a subscription that resolves while close() drains queued commands', async () => {
      const { server, port } = await listen();
      const listeners = new Set<unknown>();
      const pending = pendingSubscribe();
      const client = createClient({
        socket: {
          host: 'localhost',
          port
        },
        credentialsProvider: provider(listeners, pending)
      }).on('error', () => {});

      // close() drains and tears the socket down before 'ready', so connect() rejects
      const connecting = client.connect().catch(() => {});
      await pending.subscribed;
      const ping = client.ping();
      const closing = client.close();
      pending.release(); // the handshake goes on, so close() can still drain the PING
      assert.equal(await ping, 'OK');
      await closing;
      await connecting;
      server.close();

      assert.equal(listeners.size, 0);
    });
  });
  describe('rejectInFlight', () => {
    async function pause(client: RedisClientType, ms: number) {
      const pauser = await client.duplicate().connect();
      await pauser.sendCommand(['CLIENT', 'PAUSE', ms.toString(), 'ALL']);
      return pauser;
    }

    testUtils.testWithClient('rejects a slow reply with TimeoutReadError, and the next commands get their own replies', async client => {
      const pauser = await pause(client, 500);
      try {
        const start = Date.now();
        await assert.rejects(
          client.withCommandOptions({ timeout: 100, rejectInFlight: true }).get('k'),
          TimeoutReadError
        );
        assert.ok(Date.now() - start < 300);

        assert.equal(await client.set('k2', 'v'), 'OK');
        assert.equal(await client.get('k2'), 'v');
      } finally {
        pauser.destroy();
      }
    }, GLOBAL.SERVERS.OPEN);

    testUtils.testWithClient('without the flag, a slow reply still resolves', async client => {
      const pauser = await pause(client, 500);
      try {
        assert.equal(await client.withCommandOptions({ timeout: 100 }).get('k'), null);
      } finally {
        pauser.destroy();
      }
    }, GLOBAL.SERVERS.OPEN);

    testUtils.testWithClient('rejects an aborted sent command with AbortReadError', async client => {
      await client.set('k', 'v');
      const pauser = await pause(client, 500);
      try {
        const controller = new AbortController();
        const promise = client.withCommandOptions({ abortSignal: controller.signal, rejectInFlight: true }).get('k');
        setTimeout(() => controller.abort(), 50);
        await assert.rejects(promise, AbortReadError);

        assert.equal(await client.get('k'), 'v');
      } finally {
        pauser.destroy();
      }
    }, GLOBAL.SERVERS.OPEN);

    testUtils.testWithClient('does not time out a pipeline with a blocking command after it is sent', async client => {
      const start = Date.now();
      assert.deepEqual(
        await client.withCommandOptions({ timeout: 100, rejectInFlight: true })
          .multi().set('x', '1').blPop('q-rif', 1).execAsPipeline(),
        ['OK', null]
      );
      assert.ok(Date.now() - start >= 900);
      assert.equal(await client.get('x'), '1');
    }, GLOBAL.SERVERS.OPEN);

    testUtils.testWithClient('does not time out a blocking command after it is sent', async client => {
      const start = Date.now();
      assert.equal(
        await client.withCommandOptions({ timeout: 100, rejectInFlight: true }).blPop('q-rif', 1),
        null
      );
      assert.ok(Date.now() - start >= 900);
      assert.equal(await client.set('x', '1'), 'OK');
    }, GLOBAL.SERVERS.OPEN);

    testUtils.testWithClient('rejects a slow MULTI with TimeoutReadError and leaves the connection outside MULTI', async client => {
      const pauser = await pause(client, 500);
      try {
        await assert.rejects(
          client.withCommandOptions({ timeout: 100, rejectInFlight: true }).multi().set('m', '1').get('m').exec(),
          TimeoutReadError
        );

        assert.equal(await client.get('m'), '1');
        assert.equal(await client.ping(), 'PONG');
      } finally {
        pauser.destroy();
      }
    }, GLOBAL.SERVERS.OPEN);

    testUtils.testWithClient('rejects a slow pipeline with TimeoutReadError', async client => {
      const pauser = await pause(client, 500);
      try {
        await assert.rejects(
          client.withCommandOptions({ timeout: 100, rejectInFlight: true }).multi().set('p', '1').get('p').execAsPipeline(),
          TimeoutReadError
        );

        assert.equal(await client.get('p'), '1');
      } finally {
        pauser.destroy();
      }
    }, GLOBAL.SERVERS.OPEN);
  });
});

function countRespCommands(chunk: Buffer): number {
  let commands = 0;

  for (let i = 0; i < chunk.length; i++) {
    if (chunk[i] === 42 && (i === 0 || chunk[i - 1] === 10)) {
      commands++;
    }
  }

  return commands;
}
