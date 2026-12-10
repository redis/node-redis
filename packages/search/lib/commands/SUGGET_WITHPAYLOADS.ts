import { NullReply, ArrayReply, BlobStringReply, UnwrapReply, Command } from '@redis/client/dist/lib/RESP/types';
import { isNullReply } from '@redis/client/dist/lib/commands/generic-transformers';
import SUGGET from './SUGGET';

export default {
  parseCommand(...args: Parameters<typeof SUGGET.parseCommand>) {
    SUGGET.parseCommand(...args);
    args[0].push('WITHPAYLOADS');
  },
  transformReply(reply: NullReply | UnwrapReply<ArrayReply<BlobStringReply | NullReply>>) {
    if (isNullReply(reply)) return null;

    const transformedReply: Array<{
      suggestion: BlobStringReply;
      payload: BlobStringReply | NullReply;
    }> = new Array(reply.length / 2);
    let replyIndex = 0,
      arrIndex = 0;
    while (replyIndex < reply.length) {
      transformedReply[arrIndex++] = {
        suggestion: reply[replyIndex++] as BlobStringReply,
        payload: reply[replyIndex++]
      };
    }

    return transformedReply;
  }
} as const satisfies Command;
