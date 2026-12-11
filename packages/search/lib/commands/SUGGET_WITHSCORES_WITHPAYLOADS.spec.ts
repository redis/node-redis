import { strict as assert } from 'node:assert';
import testUtils, { GLOBAL } from '../test-utils';
import SUGGET_WITHSCORES_WITHPAYLOADS from './SUGGET_WITHSCORES_WITHPAYLOADS';
import { parseArgs } from '@redis/client/lib/commands/generic-transformers';

describe('FT.SUGGET WITHSCORES WITHPAYLOADS', () => {
  it('transformArguments', () => {
    assert.deepEqual(
      parseArgs(SUGGET_WITHSCORES_WITHPAYLOADS, 'key', 'prefix'),
      ['FT.SUGGET', 'key', 'prefix', 'WITHSCORES', 'WITHPAYLOADS']
    );
  });

  it('preserves a missing suggestion payload under RESP2 and RESP3', () => {
    const transform = SUGGET_WITHSCORES_WITHPAYLOADS.transformReply;
    const resp2 = ['suggestion', '1', null] as unknown as Parameters<typeof transform[2]>[0];
    const resp3 = ['suggestion', 1, null] as unknown as Parameters<typeof transform[3]>[0];
    const expected = [{ suggestion: 'suggestion', score: 1, payload: null }];

    assert.deepEqual(transform[2](resp2), expected);
    assert.deepEqual(transform[3](resp3), expected);
  });

  describe('client.ft.sugGetWithScoresWithPayloads', () => {
    testUtils.testWithClientIfVersionWithinRange([[8], 'LATEST'], 'null', async client => {
      assert.deepStrictEqual(
        await client.ft.sugGetWithScoresWithPayloads('key', 'prefix'),
        []
      );
    }, GLOBAL.SERVERS.OPEN);

    testUtils.testWithClientIfVersionWithinRange([[8], 'LATEST'], 'with suggestions', async client => {
      const [, reply] = await Promise.all([
        client.ft.sugAdd('key', 'string', 1, {
          PAYLOAD: 'payload'
        }),
        client.ft.sugGetWithScoresWithPayloads('key', 'string')
      ]);

      assert.ok(Array.isArray(reply));
      assert.equal(reply.length, 1);
      assert.equal(reply[0].suggestion, 'string');
      assert.equal(typeof reply[0].score, 'number');
      assert.equal(reply[0].payload, 'payload');
    }, GLOBAL.SERVERS.OPEN);
  });
});
