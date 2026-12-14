import { strict as assert } from 'node:assert';
import testUtils, { GLOBAL } from '../test-utils';
import PUBSUB_NUMSUB from './PUBSUB_NUMSUB';
import { parseArgs } from './generic-transformers';
import { RESP_TYPES } from '../RESP/decoder';

describe('PUBSUB NUMSUB', () => {
  describe('transformArguments', () => {
    it('simple', () => {
      assert.deepEqual(
        parseArgs(PUBSUB_NUMSUB),
        ['PUBSUB', 'NUMSUB']
      );
    });

    it('string', () => {
      assert.deepEqual(
        parseArgs(PUBSUB_NUMSUB, 'channel'),
        ['PUBSUB', 'NUMSUB', 'channel']
      );
    });

    it('array', () => {
      assert.deepEqual(
        parseArgs(PUBSUB_NUMSUB, ['1', '2']),
        ['PUBSUB', 'NUMSUB', '1', '2']
      );
    });
  });

  describe('transformReply', () => {
    const rawReply = [Buffer.from('channel'), 1, Buffer.from('channel2'), 2];

    it('returns a plain object by default', () => {
      assert.deepEqual(
        PUBSUB_NUMSUB.transformReply(rawReply),
        { channel: 1, channel2: 2 }
      );
    });

    it('honours the MAP typeMapping (Map)', () => {
      const reply = PUBSUB_NUMSUB.transformReply(rawReply, undefined, {
        [RESP_TYPES.MAP]: Map
      });

      assert.ok(reply instanceof Map);
      assert.deepEqual(
        [...(reply as Map<string, number>).entries()],
        [['channel', 1], ['channel2', 2]]
      );
    });

    it('honours the MAP typeMapping (Array)', () => {
      assert.deepEqual(
        PUBSUB_NUMSUB.transformReply(rawReply, undefined, {
          [RESP_TYPES.MAP]: Array
        }),
        rawReply
      );
    });
  });

  testUtils.testWithClient('client.pubSubNumSub resp2', async client => {
    assert.deepEqual(
      await client.pubSubNumSub(),
      {}
    );

    const res = await client.PUBSUB_NUMSUB(["test", "test2"]);
    assert.equal(res.test, 0);
    assert.equal(res.test2, 0);

  }, {
    ...GLOBAL.SERVERS.OPEN,
    clientOptions: {
      RESP: 2
    }
  });

  testUtils.testWithClient('client.pubSubNumSub resp3', async client => {
    assert.deepEqual(
      await client.pubSubNumSub(),
      {}
    );

    const res = await client.PUBSUB_NUMSUB(["test", "test2"]);
    assert.equal(res.test, 0);
    assert.equal(res.test2, 0);

  }, {
    ...GLOBAL.SERVERS.OPEN,
    clientOptions: {
      RESP: 3
    }
  });

  testUtils.testWithClient('client.pubSubNumSub with Map typeMapping (RESP2)', async client => {
    const reply = await client
      .withTypeMapping({ [RESP_TYPES.MAP]: Map })
      .pubSubNumSub(['test', 'test2']);

    assert.ok(reply instanceof Map);
    assert.equal(reply.get('test'), 0);
    assert.equal(reply.get('test2'), 0);
  }, {
    ...GLOBAL.SERVERS.OPEN,
    clientOptions: {
      RESP: 2
    }
  });

  testUtils.testWithClient('client.pubSubNumSub with Map typeMapping (RESP3)', async client => {
    const reply = await client
      .withTypeMapping({ [RESP_TYPES.MAP]: Map })
      .pubSubNumSub(['test', 'test2']);

    assert.ok(reply instanceof Map);
    assert.equal(reply.get('test'), 0);
    assert.equal(reply.get('test2'), 0);
  }, {
    ...GLOBAL.SERVERS.OPEN,
    clientOptions: {
      RESP: 3
    }
  });

});
