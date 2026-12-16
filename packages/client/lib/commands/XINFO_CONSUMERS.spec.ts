import { strict as assert } from 'node:assert';
import testUtils, { GLOBAL } from '../test-utils';
import XINFO_CONSUMERS from './XINFO_CONSUMERS';
import { parseArgs } from './generic-transformers';
import { RESP_TYPES } from '../RESP/decoder';

describe('XINFO CONSUMERS', () => {
  it('transformArguments', () => {
    assert.deepEqual(
      parseArgs(XINFO_CONSUMERS, 'key', 'group'),
      ['XINFO', 'CONSUMERS', 'key', 'group']
    );
  });

  testUtils.testAll('xInfoConsumers', async client => {
    const [, , reply] = await Promise.all([
      client.xGroupCreate('key', 'group', '$', {
        MKSTREAM: true
      }),
      // using `XREADGROUP` and not `XGROUP CREATECONSUMER` because the latter was introduced in Redis 6.2
      client.xReadGroup('group', 'consumer', {
        key: 'key',
        id: '0-0'
      }),
      client.xInfoConsumers('key', 'group')
    ]);

    for (const consumer of reply) {
      assert.equal(typeof consumer.name, 'string');
      assert.equal(typeof consumer.pending, 'number');
      assert.equal(typeof consumer.idle, 'number');
      if (testUtils.isVersionGreaterThan([7, 2])) {
        assert.equal(typeof consumer.inactive, 'number');
      }
    }
  }, {
    client: GLOBAL.SERVERS.OPEN,
    cluster: GLOBAL.CLUSTERS.OPEN
  });

  describe('transformReply', () => {
    const rawReply = [[
      'name', 'consumer',
      'pending', 1,
      'idle', 2,
      'inactive', 3
    ]] as unknown as Parameters<typeof XINFO_CONSUMERS.transformReply[2]>[0];

    it('returns plain objects by default', () => {
      assert.deepEqual(XINFO_CONSUMERS.transformReply[2](rawReply), [{
        name: 'consumer',
        pending: 1,
        idle: 2,
        inactive: 3
      }]);
    });

    it('honors the MAP typeMapping (Map)', () => {
      const [consumer] = XINFO_CONSUMERS.transformReply[2](rawReply, undefined, {
        [RESP_TYPES.MAP]: Map
      }) as unknown as Array<Map<string, unknown>>;

      assert.ok(consumer instanceof Map);
      assert.equal(consumer.get('name'), 'consumer');
      assert.equal(consumer.get('inactive'), 3);
    });

    it('honors the MAP typeMapping (Array)', () => {
      assert.deepEqual(
        XINFO_CONSUMERS.transformReply[2](rawReply, undefined, {
          [RESP_TYPES.MAP]: Array
        }),
        rawReply
      );
    });
  });

  for (const RESP of [2, 3] as const) {
    testUtils.testWithClient(`xInfoConsumers with Map typeMapping (RESP${RESP})`, async client => {
      await client.xGroupCreate('key', 'group', '$', {
        MKSTREAM: true
      });
      await client.xGroupCreateConsumer('key', 'group', 'consumer');

      const [consumer] = await client
        .withTypeMapping({ [RESP_TYPES.MAP]: Map })
        .xInfoConsumers('key', 'group');

      assert.ok(consumer instanceof Map);
      assert.equal(consumer.get('name'), 'consumer');
    }, {
      ...GLOBAL.SERVERS.OPEN,
      clientOptions: {
        RESP
      }
    });
  }
});
