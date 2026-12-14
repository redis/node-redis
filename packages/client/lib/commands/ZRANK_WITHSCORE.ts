import { NullReply, TuplesReply, NumberReply, BlobStringReply, DoubleReply, UnwrapReply, Command, TypeMapping } from '../RESP/types';
import { transformDoubleReply } from './generic-transformers';
import ZRANK from './ZRANK';

export default {
  parseCommand(...args: Parameters<typeof ZRANK.parseCommand>) {
    const parser = args[0];

    ZRANK.parseCommand(...args);
    parser.push('WITHSCORE');
  },
  transformReply: {
    2: (reply: UnwrapReply<NullReply | TuplesReply<[NumberReply, BlobStringReply]>>, preserve?: unknown, typeMapping?: TypeMapping) => {
      if (reply === null) return null;

      return {
        rank: reply[0],
        score: transformDoubleReply[2](reply[1], preserve, typeMapping)
      };
    },
    3: (reply: UnwrapReply<NullReply | TuplesReply<[BlobStringReply, DoubleReply]>>) => {
      if (reply === null) return null;

      return {
        rank: reply[0],
        score: reply[1]
      };
    }
  }
} as const satisfies Command;
