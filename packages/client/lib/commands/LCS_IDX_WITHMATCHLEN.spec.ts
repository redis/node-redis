import { strict as assert } from 'node:assert';
import testUtils, { GLOBAL } from '../test-utils';
import LCS_IDX_WITHMATCHLEN from './LCS_IDX_WITHMATCHLEN';
import { parseArgs } from './generic-transformers';
import { RESP_TYPES } from '../RESP/decoder';

describe('LCS IDX WITHMATCHLEN', () => {
  testUtils.isVersionGreaterThanHook([7]);

  it('transformArguments', () => {
    assert.deepEqual(
      parseArgs(LCS_IDX_WITHMATCHLEN, '1', '2'),
      ['LCS', '1', '2', 'IDX', 'WITHMATCHLEN']
    );
  });

  describe('transformReply', () => {
    const rawReply = ['matches', [[[4, 7], [5, 8], 4], [[2, 3], [0, 1], 2]], 'len', 6] as unknown as Parameters<typeof LCS_IDX_WITHMATCHLEN.transformReply[2]>[0];

    it('returns a plain object by default', () => {
      assert.deepEqual(
        LCS_IDX_WITHMATCHLEN.transformReply[2](rawReply),
        {
          matches: [[[4, 7], [5, 8], 4], [[2, 3], [0, 1], 2]],
          len: 6
        }
      );
    });

    it('honours the MAP typeMapping (Map)', () => {
      assert.deepEqual(
        LCS_IDX_WITHMATCHLEN.transformReply[2](rawReply, undefined, {
          [RESP_TYPES.MAP]: Map
        }),
        new Map<string, unknown>([
          ['matches', [[[4, 7], [5, 8], 4], [[2, 3], [0, 1], 2]]],
          ['len', 6]
        ])
      );
    });

    it('honours the MAP typeMapping (Array)', () => {
      assert.deepEqual(
        LCS_IDX_WITHMATCHLEN.transformReply[2](rawReply, undefined, {
          [RESP_TYPES.MAP]: Array
        }),
        rawReply
      );
    });
  });

  testUtils.testWithClient('client.lcsIdxWithMatchLen', async client => {
    const [, reply] = await Promise.all([
      client.mSet({
        '1': 'abc',
        '2': 'bc'
      }),
      client.lcsIdxWithMatchLen('1', '2')
    ]);

    assert.deepEqual(
      reply,
      {
        matches: [
          [[1, 2], [0, 1], 2]
        ],
        len: 2
      }
    );
  }, GLOBAL.SERVERS.OPEN);
});
