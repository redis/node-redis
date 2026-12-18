import { strict as assert } from 'node:assert';
import testUtils, { GLOBAL } from '../test-utils';
import ACL_GETUSER from './ACL_GETUSER';
import { parseArgs } from './generic-transformers';
import { RESP_TYPES } from '../RESP/decoder';

describe('ACL GETUSER', () => {
  testUtils.isVersionGreaterThanHook([6]);

  it('transformArguments', () => {
    assert.deepEqual(
      parseArgs(ACL_GETUSER, 'username'),
      ['ACL', 'GETUSER', 'username']
    );
  });

  it('transformReply passes a null reply through for nonexistent users', () => {
    assert.equal(
      (ACL_GETUSER.transformReply[2] as unknown as (reply: unknown) => unknown)(null),
      null
    );
  });

  describe('transformReply', () => {
    const selector = [
      'commands', '-@all +get',
      'keys', '%R~key*',
      'channels', ''
    ];
    const rawReply = [
      'flags', ['on', 'nopass'],
      'passwords', [],
      'commands', '+@all',
      'keys', '~*',
      'channels', '&*',
      'selectors', [selector]
    ] as unknown as Parameters<typeof ACL_GETUSER.transformReply[2]>[0];
    const transformReply = ACL_GETUSER.transformReply[2];

    it('returns a plain object by default', () => {
      assert.deepEqual(transformReply(rawReply), {
        flags: ['on', 'nopass'],
        passwords: [],
        commands: '+@all',
        keys: '~*',
        channels: '&*',
        selectors: [{
          commands: '-@all +get',
          keys: '%R~key*',
          channels: ''
        }]
      });
    });

    it('does not add fields the server did not send', () => {
      // Redis 6.0 replies without channels and selectors
      assert.deepEqual(
        Object.keys(transformReply([
          'flags', ['on'],
          'passwords', [],
          'commands', '+@all',
          'keys', ['*']
        ] as unknown as typeof rawReply)!),
        ['flags', 'passwords', 'commands', 'keys']
      );
    });

    it('honors the MAP typeMapping (Map)', () => {
      const user = transformReply(rawReply, undefined, {
        [RESP_TYPES.MAP]: Map
      }) as unknown as Map<string, unknown>;

      assert.ok(user instanceof Map);
      assert.equal(user.get('commands'), '+@all');
      const [selectorReply] = user.get('selectors') as Array<Map<string, unknown>>;
      assert.ok(selectorReply instanceof Map);
      assert.equal(selectorReply.get('keys'), '%R~key*');
    });

    it('honors the MAP typeMapping (Array)', () => {
      assert.deepEqual(
        transformReply(rawReply, undefined, {
          [RESP_TYPES.MAP]: Array
        }),
        rawReply
      );
    });
  });

  testUtils.testWithClient('client.aclGetUser', async client => {
    const reply = await client.aclGetUser('default');

    assert.ok(Array.isArray(reply.passwords));
    assert.equal(typeof reply.commands, 'string');
    assert.ok(Array.isArray(reply.flags));

    if (testUtils.isVersionGreaterThan([7])) {
      assert.equal(typeof reply.keys, 'string');
      assert.equal(typeof reply.channels, 'string');
      assert.ok(Array.isArray(reply.selectors));
    } else {
      assert.ok(Array.isArray(reply.keys));

      if (testUtils.isVersionGreaterThan([6, 2])) {
        assert.ok(Array.isArray(reply.channels));
      }
    }
  }, GLOBAL.SERVERS.OPEN);

  testUtils.testWithClient('client.aclGetUser with structural assertion', async client => {
    const reply = await client.aclGetUser('default');

    // Structurally assert the complete response shape to catch RESP2→RESP3 differences
    // The response must be an object (not an array) with specific fields
    assert.equal(typeof reply, 'object');
    assert.ok(reply !== null);
    assert.ok(!Array.isArray(reply)); // Must be object, not array

    // Deep structural assertion: verify all expected keys exist and have correct types
    assert.ok('flags' in reply);
    assert.ok('passwords' in reply);
    assert.ok('commands' in reply);
    assert.ok('keys' in reply);
    assert.ok('channels' in reply);

    assert.ok(Array.isArray(reply.flags));
    assert.ok(Array.isArray(reply.passwords));
    assert.equal(typeof reply.commands, 'string');

    // Verify the structure matches expected object shape, not a flat array
    const expectedKeys = testUtils.isVersionGreaterThan([7])
      ? ['channels', 'commands', 'flags', 'keys', 'passwords', 'selectors']
      : testUtils.isVersionGreaterThan([6, 2])
        ? ['channels', 'commands', 'flags', 'keys', 'passwords']
        : ['commands', 'flags', 'keys', 'passwords'];

    assert.deepEqual(Object.keys(reply).sort(), expectedKeys.sort());
  }, GLOBAL.SERVERS.OPEN);
});
