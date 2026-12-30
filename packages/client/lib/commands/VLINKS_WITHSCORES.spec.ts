import { strict as assert } from 'node:assert';
import testUtils, { GLOBAL } from '../test-utils';
import VLINKS_WITHSCORES from './VLINKS_WITHSCORES';
import { BasicCommandParser } from '../client/parser';
import { RESP_TYPES } from '../RESP/decoder';

describe('VLINKS WITHSCORES', () => {
  it('parseCommand', () => {
    const parser = new BasicCommandParser();
    VLINKS_WITHSCORES.parseCommand(parser, 'key', 'element');
    assert.deepEqual(parser.redisArgs, [
      'VLINKS',
      'key',
      'element',
      'WITHSCORES'
    ]);
  });

  it('honours typeMapping for RESP2 scores', () => {
    assert.deepEqual(
      VLINKS_WITHSCORES.transformReply[2]([['element1', '1.5']], undefined, { [RESP_TYPES.DOUBLE]: String }),
      [{ element1: '1.5' }]
    );
  });

  it('returns a plain object with numeric scores for each layer by default on RESP2', () => {
    assert.deepEqual(
      VLINKS_WITHSCORES.transformReply[2]([['element1', '0.5'], ['element1', '0.5', 'element2', '1']]),
      [{ element1: 0.5 }, { element1: 0.5, element2: 1 }]
    );
  });

  it('returns a Map with numeric scores for each layer on RESP2 when requested', () => {
    assert.deepEqual(
      VLINKS_WITHSCORES.transformReply[2]([['element1', '0.5'], ['element1', '0.5', 'element2', '1']], undefined, {
        [RESP_TYPES.MAP]: Map
      }),
      [new Map([['element1', 0.5]]), new Map([['element1', 0.5], ['element2', 1]])]
    );
  });

  it('preserves buffer elements and string scores in a flat array for each layer on RESP2', () => {
    const element = Buffer.from('element1');
    assert.deepEqual(
      VLINKS_WITHSCORES.transformReply[2]([[element, Buffer.from('0.5')], []], undefined, {
        [RESP_TYPES.MAP]: Array,
        [RESP_TYPES.BLOB_STRING]: Buffer,
        [RESP_TYPES.DOUBLE]: String
      }),
      [[element, '0.5'], []]
    );
  });

  testUtils.testAll(
    'vLinksWithScores',
    async client => {
      // Create a vector set with multiple elements to build HNSW graph layers
      await client.vAdd('key', [1.0, 2.0, 3.0], 'element1');
      await client.vAdd('key', [1.1, 2.1, 3.1], 'element2');
      await client.vAdd('key', [1.2, 2.2, 3.2], 'element3');
      await client.vAdd('key', [2.0, 3.0, 4.0], 'element4');

      const result = await client.vLinksWithScores('key', 'element1');

      assert.ok(Array.isArray(result));

      for (const layer of result) {
        assert.equal(
          typeof layer,
          'object'
        );
      }

      assert.ok(result.length >= 1, 'Should have at least layer 0');
    },
    {
      client: { ...GLOBAL.SERVERS.OPEN, minimumDockerVersion: [8, 0] },
      cluster: { ...GLOBAL.CLUSTERS.OPEN, minimumDockerVersion: [8, 0] }
    }
  );

  testUtils.testWithClient(
    'vLinksWithScores with RESP3',
    async client => {
      await client.vAdd('resp3-key', [1.0, 2.0, 3.0], 'element1');
      await client.vAdd('resp3-key', [1.1, 2.1, 3.1], 'element2');
      await client.vAdd('resp3-key', [1.2, 2.2, 3.2], 'element3');
      await client.vAdd('resp3-key', [2.0, 3.0, 4.0], 'element4');

      const result = await client.vLinksWithScores('resp3-key', 'element1');

      assert.ok(Array.isArray(result));

      for (const layer of result) {
        assert.equal(
          typeof layer,
          'object'
        );
      }

      assert.ok(result.length >= 1, 'Should have at least layer 0');
    },
    {
      ...GLOBAL.SERVERS.OPEN,
      clientOptions: {
        RESP: 3
      },
      minimumDockerVersion: [8, 0]
    }
  );

  for (const RESP of [2, 3] as const) {
    testUtils.testAll(`vLinksWithScores on a missing key or element (RESP${RESP})`, async client => {
      assert.equal(await client.vLinksWithScores('missing', 'element'), null);

      await client.vAdd('key', [1.0, 2.0, 3.0], 'element');
      assert.equal(await client.vLinksWithScores('key', 'missing'), null);
    }, {
      client: { ...GLOBAL.SERVERS.OPEN, clientOptions: { RESP }, minimumDockerVersion: [8, 0] },
      cluster: { ...GLOBAL.CLUSTERS.OPEN, clusterConfiguration: { RESP }, minimumDockerVersion: [8, 0] }
    });
  }
});
