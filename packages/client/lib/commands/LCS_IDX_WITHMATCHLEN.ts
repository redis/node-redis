import { TuplesToMapReply, BlobStringReply, ArrayReply, TuplesReply, NumberReply, UnwrapReply, Resp2Reply, Command, TypeMapping } from '../RESP/types';
import LCS_IDX, { LcsIdxRange } from './LCS_IDX';
import { transformTuplesReply } from './generic-transformers';

export type LcsIdxWithMatchLenMatches = ArrayReply<
  TuplesReply<[
    key1: LcsIdxRange,
    key2: LcsIdxRange,
    len: NumberReply
  ]>
>;

export type LcsIdxWithMatchLenReply = TuplesToMapReply<[
  [BlobStringReply<'matches'>, LcsIdxWithMatchLenMatches],
  [BlobStringReply<'len'>, NumberReply]
]>;

export default {
  parseCommand(...args: Parameters<typeof LCS_IDX.parseCommand>) {
    const parser = args[0];
    LCS_IDX.parseCommand(...args);
    parser.push('WITHMATCHLEN');
  },
  transformReply: {
    2: (
      reply: UnwrapReply<Resp2Reply<LcsIdxWithMatchLenReply>>,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches TransformReply contract
      preserve?: any,
      typeMapping?: TypeMapping
    ) => transformTuplesReply(
      reply as unknown as ArrayReply<BlobStringReply>,
      preserve,
      typeMapping
    ) as unknown as LcsIdxWithMatchLenReply,
    3: undefined as unknown as () => LcsIdxWithMatchLenReply
  }
} as const satisfies Command;
