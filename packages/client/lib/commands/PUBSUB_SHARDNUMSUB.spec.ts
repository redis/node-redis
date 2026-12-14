import { strict as assert } from 'assert';
import testUtils, { GLOBAL } from '../test-utils';
import PUBSUB_SHARDNUMSUB from './PUBSUB_SHARDNUMSUB';
import { parseArgs } from './generic-transformers';
import { RESP_TYPES } from '../RESP/decoder';

describe('PUBSUB SHARDNUMSUB', () => {
  testUtils.isVersionGreaterThanHook([7]);

  describe('transformArguments', () => {
    it('simple', () => {
      assert.deepEqual(
        parseArgs(PUBSUB_SHARDNUMSUB),
        ['PUBSUB', 'SHARDNUMSUB']
      );
    });

    it('string', () => {
      assert.deepEqual(
        parseArgs(PUBSUB_SHARDNUMSUB, 'channel'),
        ['PUBSUB', 'SHARDNUMSUB', 'channel']
      );
    });

    it('array', () => {
      assert.deepEqual(
        parseArgs(PUBSUB_SHARDNUMSUB, ['1', '2']),
        ['PUBSUB', 'SHARDNUMSUB', '1', '2']
      );
    });
  });

  describe('transformReply', () => {
    const rawReply = [Buffer.from('foo'), 1, Buffer.from('bar'), 2];

    it('returns a plain object by default', () => {
      assert.deepEqual(
        PUBSUB_SHARDNUMSUB.transformReply(rawReply),
        { foo: 1, bar: 2 }
      );
    });

    it('honours the MAP typeMapping (Map)', () => {
      const reply = PUBSUB_SHARDNUMSUB.transformReply(rawReply, undefined, {
        [RESP_TYPES.MAP]: Map
      });

      assert.ok(reply instanceof Map);
      assert.deepEqual(
        [...(reply as Map<string, number>).entries()],
        [['foo', 1], ['bar', 2]]
      );
    });

    it('honours the MAP typeMapping (Array)', () => {
      assert.deepEqual(
        PUBSUB_SHARDNUMSUB.transformReply(rawReply, undefined, {
          [RESP_TYPES.MAP]: Array
        }),
        rawReply
      );
    });
  });

  testUtils.testWithClient('client.pubSubShardNumSub', async client => {
    assert.deepEqual(
      await client.pubSubShardNumSub(['foo', 'bar']),
      Object.defineProperties({}, {
        foo: {
          value: 0,
          configurable: true,
          enumerable: true
        },
        bar: {
          value: 0,
          configurable: true,
          enumerable: true
        }
      })
    );
  }, GLOBAL.SERVERS.OPEN);

  testUtils.testWithClient('client.pubSubShardNumSub with Map typeMapping', async client => {
    const reply = await client
      .withTypeMapping({ [RESP_TYPES.MAP]: Map })
      .pubSubShardNumSub(['foo', 'bar']);

    assert.ok(reply instanceof Map);
    assert.equal(reply.get('foo'), 0);
    assert.equal(reply.get('bar'), 0);
  }, GLOBAL.SERVERS.OPEN);
});
