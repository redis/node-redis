import { strict as assert } from 'node:assert';
import { RESP_TYPES } from '../RESP/decoder';
import testUtils, { GLOBAL } from '../test-utils';
import { parseArgs } from './generic-transformers';
import ZSCAN from './ZSCAN';

describe('ZSCAN', () => {
  describe('transformArguments', () => {
    it('cusror only', () => {
      assert.deepEqual(
        parseArgs(ZSCAN, 'key', '0'),
        ['ZSCAN', 'key', '0']
      );
    });

    it('with MATCH', () => {
      assert.deepEqual(
        parseArgs(ZSCAN, 'key', '0', {
          MATCH: 'pattern'
        }),
        ['ZSCAN', 'key', '0', 'MATCH', 'pattern']
      );
    });

    it('with COUNT', () => {
      assert.deepEqual(
        parseArgs(ZSCAN, 'key', '0', {
          COUNT: 1
        }),
        ['ZSCAN', 'key', '0', 'COUNT', '1']
      );
    });

    it('with MATCH & COUNT', () => {
      assert.deepEqual(
        parseArgs(ZSCAN, 'key', '0', {
          MATCH: 'pattern',
          COUNT: 1
        }),
        ['ZSCAN', 'key', '0', 'MATCH', 'pattern', 'COUNT', '1']
      );
    });
  });

  describe('transformReply', () => {
    it('without a type mapping', () => {
      assert.deepEqual(
        ZSCAN.transformReply(['0', ['a', '1.5', 'b', 'inf']] as never),
        {
          cursor: '0',
          members: [
            { value: 'a', score: 1.5 },
            { value: 'b', score: Infinity }
          ]
        }
      );
    });

    it('with DOUBLE mapped to String', () => {
      assert.deepEqual(
        ZSCAN.transformReply(['0', ['a', '1.5', 'b', 'inf']] as never, undefined, {
          [RESP_TYPES.DOUBLE]: String
        }),
        {
          cursor: '0',
          members: [
            { value: 'a', score: '1.5' },
            { value: 'b', score: 'inf' }
          ]
        }
      );
    });
  });

  // ZSCAN scores are bulk strings on both protocols
  for (const RESP of [2, 3] as const) {
    testUtils.testWithClient(`zScan with DOUBLE mapped to String on RESP${RESP}`, async client => {
      const mapped = client.withTypeMapping({
        [RESP_TYPES.DOUBLE]: String
      });

      await client.zAdd('key', { value: 'member', score: 1.5 });

      const { members } = await mapped.zScan('key', '0');
      assert.deepEqual(members, [{ value: 'member', score: '1.5' }]);
      assert.deepEqual(members, await mapped.zRangeWithScores('key', 0, -1));
    }, {
      ...GLOBAL.SERVERS.OPEN,
      clientOptions: { RESP }
    });
  }

  testUtils.testWithClient('zScan', async client => {
    assert.deepEqual(
      await client.zScan('key', '0'),
      {
        cursor: '0',
        members: []
      }
    );
  }, GLOBAL.SERVERS.OPEN);
});
