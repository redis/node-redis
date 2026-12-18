import { CommandParser } from '../client/parser';
import { RedisArgument, TuplesToMapReply, BlobStringReply, ArrayReply, NullReply, SetReply, UnwrapReply, Resp2Reply, Command, TypeMapping } from '../RESP/types';
import { transformTuplesReply } from './generic-transformers';

export interface FunctionListOptions {
  LIBRARYNAME?: RedisArgument;
}

export type FunctionListReplyItem = [
  [BlobStringReply<'library_name'>, BlobStringReply | NullReply],
  [BlobStringReply<'engine'>, BlobStringReply],
  [BlobStringReply<'functions'>, ArrayReply<TuplesToMapReply<[
    [BlobStringReply<'name'>, BlobStringReply],
    [BlobStringReply<'description'>, BlobStringReply | NullReply],
    [BlobStringReply<'flags'>, SetReply<BlobStringReply>],
  ]>>]
];

export type FunctionListReply = ArrayReply<TuplesToMapReply<FunctionListReplyItem>>;

// On RESP2 the flags arrive as an array, which the SET type mapping does not convert
export type FunctionListResp2ReplyItem = [
  [BlobStringReply<'library_name'>, BlobStringReply | NullReply],
  [BlobStringReply<'engine'>, BlobStringReply],
  [BlobStringReply<'functions'>, ArrayReply<TuplesToMapReply<[
    [BlobStringReply<'name'>, BlobStringReply],
    [BlobStringReply<'description'>, BlobStringReply | NullReply],
    [BlobStringReply<'flags'>, ArrayReply<BlobStringReply>],
  ]>>]
];

export type FunctionListResp2Reply = ArrayReply<TuplesToMapReply<FunctionListResp2ReplyItem>>;

/**
 * Transforms each library of a RESP2 FUNCTION LIST (or FUNCTION LIST WITHCODE) reply,
 * and each of its functions, into the type the MAP type mapping asks for
 */
export function transformFunctionListResp2Reply(
  reply: Array<unknown>,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches TransformReply contract
  preserve?: any,
  typeMapping?: TypeMapping
) {
  return reply.map(library => {
    const tuples = [...(library as Array<unknown>)];
    for (let i = 0; i < tuples.length; i += 2) {
      if (tuples[i]?.toString() === 'functions' && Array.isArray(tuples[i + 1])) {
        tuples[i + 1] = (tuples[i + 1] as Array<unknown>).map(fn => transformTuplesReply(
          fn as ArrayReply<BlobStringReply>,
          preserve,
          typeMapping
        ));
      }
    }

    return transformTuplesReply(
      tuples as unknown as ArrayReply<BlobStringReply>,
      preserve,
      typeMapping
    );
  });
}

export default {
  IS_READ_ONLY: true,
  parseCommand(parser: CommandParser, options?: FunctionListOptions) {
    parser.push('FUNCTION', 'LIST');

    if (options?.LIBRARYNAME !== undefined) {
      parser.push('LIBRARYNAME', options.LIBRARYNAME);
    }
  },
  transformReply: {
    2: (
      reply: UnwrapReply<Resp2Reply<FunctionListReply>>,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches TransformReply contract
      preserve?: any,
      typeMapping?: TypeMapping
    ) => {
      return transformFunctionListResp2Reply(reply, preserve, typeMapping) as unknown as FunctionListResp2Reply;
    },
    3: undefined as unknown as () => FunctionListReply
  }
} as const satisfies Command;
