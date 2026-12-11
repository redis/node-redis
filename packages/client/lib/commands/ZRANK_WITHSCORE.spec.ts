import { strict as assert } from 'node:assert';
import testUtils, { GLOBAL } from '../test-utils';
import ZRANK_WITHSCORE from './ZRANK_WITHSCORE';
import { parseArgs } from './generic-transformers';
import { RESP_TYPES } from '../RESP/decoder';

describe('ZRANK WITHSCORE', () => {
  testUtils.isVersionGreaterThanHook([7, 2]);

  it('transformArguments', () => {
    assert.deepEqual(
      parseArgs(ZRANK_WITHSCORE, 'key', 'member'),
      ['ZRANK', 'key', 'member', 'WITHSCORE']
    );
  });

  it('transformReply on RESP2 with an infinite score', () => {
    assert.deepEqual(
      ZRANK_WITHSCORE.transformReply[2]([2, 'inf']),
      { rank: 2, score: Infinity }
    );
    assert.deepEqual(
      ZRANK_WITHSCORE.transformReply[2]([0, '-inf']),
      { rank: 0, score: -Infinity }
    );
  });

  it('transformReply on RESP2 with a DOUBLE type mapping', () => {
    assert.deepEqual(
      ZRANK_WITHSCORE.transformReply[2]([1, '1.5'], undefined, { [RESP_TYPES.DOUBLE]: String }),
      { rank: 1, score: '1.5' }
    );
  });

  testUtils.testWithClient('zRankWithScore - infinite scores on RESP2', async client => {
    await client.zAdd('key', [
      { value: 'low', score: -Infinity },
      { value: 'high', score: Infinity }
    ]);

    assert.deepEqual(
      await client.zRankWithScore('key', 'low'),
      { rank: 0, score: -Infinity }
    );
    assert.deepEqual(
      await client.zRankWithScore('key', 'high'),
      { rank: 1, score: Infinity }
    );
  }, {
    ...GLOBAL.SERVERS.OPEN,
    clientOptions: {
      RESP: 2
    }
  });

  testUtils.testAll('zRankWithScore - null', async client => {
    assert.equal(
      await client.zRankWithScore('key', 'member'),
      null
    );
  }, {
    client: GLOBAL.SERVERS.OPEN,
    cluster: GLOBAL.CLUSTERS.OPEN
  });

  testUtils.testAll('zRankWithScore - with member', async client => {
    const member = {
      value: '1',
      score: 1
    }

    const [, reply] = await Promise.all([
      client.zAdd('key', member),
      client.zRankWithScore('key', member.value)
    ])
    assert.deepEqual(
      reply,
      {
        rank: 0,
        score: 1
      }
    );
  }, {
    client: GLOBAL.SERVERS.OPEN,
    cluster: GLOBAL.CLUSTERS.OPEN
  });
});
