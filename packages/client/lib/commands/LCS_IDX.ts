import { CommandParser } from '../client/parser';
import { RedisArgument, TuplesToMapReply, BlobStringReply, ArrayReply, NumberReply, UnwrapReply, Resp2Reply, Command, TuplesReply, TypeMapping } from '../RESP/types';
import LCS from './LCS';
import { transformTuplesReply } from './generic-transformers';

export interface LcsIdxOptions {
  MINMATCHLEN?: number;
}

export type LcsIdxRange = TuplesReply<[
  start: NumberReply,
  end: NumberReply
]>;

export type LcsIdxMatches = ArrayReply<
  TuplesReply<[
    key1: LcsIdxRange,
    key2: LcsIdxRange
  ]>
>;

export type LcsIdxReply = TuplesToMapReply<[
  [BlobStringReply<'matches'>, LcsIdxMatches],
  [BlobStringReply<'len'>, NumberReply]
]>;

export default {
  parseCommand(
    parser: CommandParser,
    key1: RedisArgument,
    key2: RedisArgument,
    options?: LcsIdxOptions
  ) {
    LCS.parseCommand(parser, key1, key2);

    parser.push('IDX');

    if (options?.MINMATCHLEN) {
      parser.push('MINMATCHLEN', options.MINMATCHLEN.toString());
    }
  },
  transformReply: {
    2: (
      reply: UnwrapReply<Resp2Reply<LcsIdxReply>>,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches TransformReply contract
      preserve?: any,
      typeMapping?: TypeMapping
    ) => transformTuplesReply(
      reply as unknown as ArrayReply<BlobStringReply>,
      preserve,
      typeMapping
    ) as unknown as LcsIdxReply,
    3: undefined as unknown as () => LcsIdxReply
  }
} as const satisfies Command;
