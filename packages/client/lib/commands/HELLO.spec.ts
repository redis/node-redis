import { strict as assert } from 'node:assert';
import testUtils, { GLOBAL } from '../test-utils';
import HELLO from './HELLO';
import { parseArgs } from './generic-transformers';
import { DEFAULT_RESP } from '../RESP/types';
import { RESP_TYPES } from '../RESP/decoder';

describe('HELLO', () => {
  testUtils.isVersionGreaterThanHook([6]);

  describe('transformArguments', () => {
    it('simple', () => {
      assert.deepEqual(
        parseArgs(HELLO),
        ['HELLO']
      );
    });

    it('with protover', () => {
      assert.deepEqual(
        parseArgs(HELLO, 3),
        ['HELLO', '3']
      );
    });

    it('with protover, AUTH', () => {
      assert.deepEqual(
        parseArgs(HELLO, 3, {
          AUTH: {
            username: 'username',
            password: 'password'
          }
        }),
        ['HELLO', '3', 'AUTH', 'username', 'password']
      );
    });

    it('with protover, SETNAME', () => {
      assert.deepEqual(
        parseArgs(HELLO, 3, {
          SETNAME: 'name'
        }),
        ['HELLO', '3', 'SETNAME', 'name']
      );
    });

    it('with protover, SETNAME empty', () => {
      assert.deepEqual(
        parseArgs(HELLO, 3, {
          SETNAME: ''
        }),
        ['HELLO', '3', 'SETNAME', '']
      );
    });

    it('with protover, AUTH, SETNAME', () => {
      assert.deepEqual(
        parseArgs(HELLO, 3, {
          AUTH: {
            username: 'username',
            password: 'password'
          },
          SETNAME: 'name'
        }),
        ['HELLO', '3', 'AUTH', 'username', 'password', 'SETNAME', 'name']
      );
    });
  });

  testUtils.testWithClient('client.hello', async client => {
    const reply = await client.hello();
    assert.equal(reply.server, 'redis');
    assert.equal(typeof reply.version, 'string');
    assert.equal(reply.proto, client.options.RESP ?? DEFAULT_RESP);
    assert.equal(typeof reply.id, 'number');
    assert.equal(reply.mode, 'standalone');
    assert.equal(reply.role, 'master');
    assert.ok(reply.modules instanceof Array);
  }, {
    ...GLOBAL.SERVERS.OPEN,
    minimumDockerVersion: [6, 2]
  });

  it('transformReply RESP2 maps each module like MODULE LIST', () => {
    const reply = HELLO.transformReply[2]([
      'server', 'redis',
      'version', '8.0.0',
      'proto', 2,
      'id', 1,
      'mode', 'standalone',
      'role', 'master',
      'modules', [
        ['name', 'search', 'ver', 80000, 'path', '/path/redisearch.so', 'args', []]
      ]
    ] as unknown as Parameters<typeof HELLO.transformReply[2]>[0]);

    assert.deepEqual(reply.modules, [
      { name: 'search', ver: 80000, path: '/path/redisearch.so', args: [] }
    ]);
  });

  it('transformReply RESP2 reads a Sentinel reply, which has no role', () => {
    const reply = HELLO.transformReply[2]([
      'server', 'redis',
      'version', '8.0.0',
      'proto', 2,
      'id', 1,
      'mode', 'sentinel',
      'modules', []
    ] as unknown as Parameters<typeof HELLO.transformReply[2]>[0]);

    assert.equal(reply.mode, 'sentinel');
    assert.equal(reply.role, undefined);
    assert.deepEqual(reply.modules, []);
  });

  describe('transformReply RESP2 typeMapping', () => {
    const rawReply = [
      'server', 'redis',
      'version', '8.0.0',
      'proto', 2,
      'id', 1,
      'mode', 'standalone',
      'role', 'master',
      'modules', [
        ['name', 'search', 'ver', 80000]
      ]
    ] as unknown as Parameters<typeof HELLO.transformReply[2]>[0];

    it('honors the MAP typeMapping (Map)', () => {
      const reply = HELLO.transformReply[2](rawReply, undefined, {
        [RESP_TYPES.MAP]: Map
      }) as unknown as Map<string, unknown>;

      assert.ok(reply instanceof Map);
      assert.equal(reply.get('server'), 'redis');
      assert.equal(reply.get('proto'), 2);
      assert.equal(reply.get('role'), 'master');

      const modules = reply.get('modules') as Array<Map<string, unknown>>;
      assert.equal(modules.length, 1);
      assert.ok(modules[0] instanceof Map);
      assert.equal(modules[0].get('name'), 'search');
      assert.equal(modules[0].get('ver'), 80000);
    });

    it('honors the MAP typeMapping (Array)', () => {
      assert.deepEqual(
        HELLO.transformReply[2](rawReply, undefined, {
          [RESP_TYPES.MAP]: Array
        }),
        rawReply
      );
    });
  });

  testUtils.testWithClient('client.hello RESP2 modules', async client => {
    const reply = await client.hello();
    assert.equal(reply.proto, 2);
    assert.ok(Array.isArray(reply.modules));
    for (const module of reply.modules) {
      assert.ok(!Array.isArray(module));
      assert.equal(typeof module.name, 'string');
      assert.equal(typeof module.ver, 'number');
    }
  }, {
    ...GLOBAL.SERVERS.OPEN,
    clientOptions: {
      RESP: 2
    },
    minimumDockerVersion: [6, 2]
  });

  testUtils.testWithClient('client.hello RESP2 with the MAP typeMapping', async client => {
    const reply = await client.withTypeMapping({
      [RESP_TYPES.MAP]: Map
    }).hello() as unknown as Map<string, unknown>;

    assert.ok(reply instanceof Map);
    assert.equal(reply.get('proto'), 2);
    assert.ok(Array.isArray(reply.get('modules')));
  }, {
    ...GLOBAL.SERVERS.OPEN,
    clientOptions: {
      RESP: 2
    },
    minimumDockerVersion: [6, 2]
  });

  testUtils.testWithClient('client.hello with an empty SETNAME', async client => {
    await client.clientSetName('hello-name');

    await client.hello(client.options.RESP ?? DEFAULT_RESP, {
      SETNAME: ''
    });

    assert.equal(await client.clientGetName(), null);
  }, {
    ...GLOBAL.SERVERS.OPEN,
    minimumDockerVersion: [6, 2]
  });
});
