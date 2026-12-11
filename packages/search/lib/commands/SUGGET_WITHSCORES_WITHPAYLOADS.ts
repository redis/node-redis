import { NullReply, ArrayReply, BlobStringReply, DoubleReply, UnwrapReply, Command, TypeMapping } from '@redis/client/dist/lib/RESP/types';
import { isNullReply, transformDoubleReply } from '@redis/client/dist/lib/commands/generic-transformers';
import SUGGET from './SUGGET';

type SuggestScoreWithPayload = {
  suggestion: BlobStringReply;
  score: DoubleReply;
  payload: BlobStringReply | NullReply;
}

export default {
  parseCommand(...args: Parameters<typeof SUGGET.parseCommand>) {
    SUGGET.parseCommand(...args);
    args[0].push(
      'WITHSCORES',
      'WITHPAYLOADS'
    );
  },
  transformReply: {
    2: (reply: NullReply | UnwrapReply<ArrayReply<BlobStringReply | NullReply>>, preserve?: unknown, typeMapping?: TypeMapping) => {
      if (isNullReply(reply)) return null;

      const transformedReply: Array<SuggestScoreWithPayload> = new Array(reply.length / 3);
      let replyIndex = 0,
        arrIndex = 0;
      while (replyIndex < reply.length) {
        transformedReply[arrIndex++] = {
          suggestion: reply[replyIndex++] as BlobStringReply,
          score: transformDoubleReply[2](reply[replyIndex++] as BlobStringReply, preserve, typeMapping),
          payload: reply[replyIndex++]
        };
      }

      return transformedReply;
    },
    3: (reply: NullReply | UnwrapReply<ArrayReply<BlobStringReply | DoubleReply | NullReply>>) => {
      if (isNullReply(reply)) return null;

      const transformedReply: Array<SuggestScoreWithPayload> = new Array(reply.length / 3);
      let replyIndex = 0,
        arrIndex = 0;
      while (replyIndex < reply.length) {
        transformedReply[arrIndex++] = {
          suggestion: reply[replyIndex++] as BlobStringReply,
          score: reply[replyIndex++] as DoubleReply,
          payload: reply[replyIndex++] as BlobStringReply | NullReply
        };
      }

      return transformedReply;
    }
  }
} as const satisfies Command;
