import { TuplesToMapReply, BlobStringReply, ArrayReply, UnwrapReply, Resp2Reply, Command, TypeMapping } from '../RESP/types';
import FUNCTION_LIST, { FunctionListReplyItem, FunctionListResp2ReplyItem, transformFunctionListResp2Reply } from './FUNCTION_LIST';

export type FunctionListWithCodeReply = ArrayReply<TuplesToMapReply<[
  ...FunctionListReplyItem,
  [BlobStringReply<'library_code'>, BlobStringReply],
]>>;

type FunctionListWithCodeResp2Reply = ArrayReply<TuplesToMapReply<[
  ...FunctionListResp2ReplyItem,
  [BlobStringReply<'library_code'>, BlobStringReply],
]>>;

export default {
  IS_READ_ONLY: true,
  parseCommand(...args: Parameters<typeof FUNCTION_LIST.parseCommand>) {
    FUNCTION_LIST.parseCommand(...args);
    args[0].push('WITHCODE');
  },
  transformReply: {
    2: (
      reply: UnwrapReply<Resp2Reply<FunctionListWithCodeReply>>,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches TransformReply contract
      preserve?: any,
      typeMapping?: TypeMapping
    ) => {
      return transformFunctionListResp2Reply(reply, preserve, typeMapping) as unknown as FunctionListWithCodeResp2Reply;
    },
    3: undefined as unknown as () => FunctionListWithCodeReply
  }
} as const satisfies Command;
