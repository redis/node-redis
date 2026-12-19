import { CommandParser } from '@redis/client/dist/lib/client/parser';
import { RedisArgument, TuplesReply, NumberReply, DoubleReply, BlobStringReply, UnwrapReply, Resp2Reply, Command, TypeMapping } from '@redis/client/dist/lib/RESP/types';
import { transformDoubleReply } from '@redis/client/dist/lib/commands/generic-transformers';

export interface TsGetOptions {
  LATEST?: boolean;
}

export type TsGetReply = TuplesReply<[]> | TuplesReply<[NumberReply, DoubleReply]>;

export default {
  parseCommand(parser: CommandParser, key: RedisArgument, options?: TsGetOptions) {
    parser.push('TS.GET');
    parser.pushKey(key);
    
    if (options?.LATEST) {
      parser.push('LATEST');
    }
  },
  transformReply: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches TransformReply contract
    2(reply: UnwrapReply<Resp2Reply<TsGetReply>>, preserve?: any, typeMapping?: TypeMapping) {
      return reply.length === 0 ? null : {
        timestamp: reply[0],
        value: transformDoubleReply[2](reply[1] as unknown as BlobStringReply, preserve, typeMapping)
      };
    },
    3(reply: UnwrapReply<TsGetReply>) {
      return reply.length === 0 ? null : {
        timestamp: reply[0],
        value: reply[1]
      };
    }
  }
} as const satisfies Command;
