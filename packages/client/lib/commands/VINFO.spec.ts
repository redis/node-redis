import { strict as assert } from 'node:assert';
import testUtils, { GLOBAL } from '../test-utils';
import VINFO from './VINFO';
import { BasicCommandParser } from '../client/parser';
import { RESP_TYPES } from '../RESP/decoder';

describe('VINFO', () => {
  it('parseCommand', () => {
    const parser = new BasicCommandParser();
    VINFO.parseCommand(parser, 'key');
    assert.deepEqual(
      parser.redisArgs,
      ['VINFO', 'key']
    );
  });

  describe('transformReply', () => {
    const rawReply = [
      Buffer.from('quant-type'), Buffer.from('int8'),
      Buffer.from('vector-dim'), 3,
      Buffer.from('size'), 1,
      Buffer.from('max-level'), 0
    ];

    it('returns a plain object by default', () => {
      assert.deepEqual(
        VINFO.transformReply[2](rawReply),
        {
          'quant-type': Buffer.from('int8'),
          'vector-dim': 3,
          'size': 1,
          'max-level': 0
        }
      );
    });

    it('returns null for a missing key', () => {
      assert.equal(VINFO.transformReply[2](null), null);
    });

    it('honours the MAP typeMapping (Map)', () => {
      const reply = VINFO.transformReply[2](rawReply, undefined, {
        [RESP_TYPES.MAP]: Map
      });

      assert.ok(reply instanceof Map);
      assert.deepEqual(
        [...(reply as Map<string, unknown>).entries()],
        [
          ['quant-type', Buffer.from('int8')],
          ['vector-dim', 3],
          ['size', 1],
          ['max-level', 0]
        ]
      );
    });

    it('honours the MAP typeMapping (Array)', () => {
      assert.deepEqual(
        VINFO.transformReply[2](rawReply, undefined, {
          [RESP_TYPES.MAP]: Array
        }),
        rawReply
      );
    });
  });

  testUtils.testAll('vInfo', async client => {
    await client.vAdd('key', [1.0, 2.0, 3.0], 'element');

    const result = await client.vInfo('key');
    assert.ok(typeof result === 'object' && result !== null);
    assert.equal(Array.isArray(result), false);
    assert.equal(result instanceof Map, false);

    const expectedKeys = [
      'quant-type',
      'hnsw-m',
      'vector-dim',
      'projection-input-dim',
      'size',
      'max-level',
      'attributes-count',
      'vset-uid',
      'hnsw-max-node-uid'
    ];

    assert.deepEqual(
      Object.keys(result).sort(),
      expectedKeys.sort()
    );

    assert.equal(result['vector-dim'], 3);
    assert.equal(result['size'], 1);
  }, {
    client: { ...GLOBAL.SERVERS.OPEN, minimumDockerVersion: [8, 0] },
    cluster: { ...GLOBAL.CLUSTERS.OPEN, minimumDockerVersion: [8, 0] }
  });

  for (const RESP of [2, 3] as const) {
    testUtils.testAll(`vInfo on a missing key (RESP${RESP})`, async client => {
      assert.equal(await client.vInfo('missing'), null);
    }, {
      client: { ...GLOBAL.SERVERS.OPEN, clientOptions: { RESP }, minimumDockerVersion: [8, 0] },
      cluster: { ...GLOBAL.CLUSTERS.OPEN, clusterConfiguration: { RESP }, minimumDockerVersion: [8, 0] }
    });
  }

  for (const RESP of [2, 3] as const) {
    testUtils.testWithClient(`client.vInfo with Map typeMapping (RESP${RESP})`, async client => {
      await client.vAdd('key', [1.0, 2.0, 3.0], 'element');

      const reply = await client
        .withTypeMapping({ [RESP_TYPES.MAP]: Map })
        .vInfo('key');

      assert.ok(reply instanceof Map);
      assert.equal(reply.get('vector-dim'), 3);
      assert.equal(reply.get('size'), 1);
    }, {
      ...GLOBAL.SERVERS.OPEN,
      clientOptions: {
        RESP
      },
      minimumDockerVersion: [8, 0]
    });
  }
});
