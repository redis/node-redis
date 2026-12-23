import { CommandParser } from "../client/parser";
import { Command, RedisArgument, BlobStringReply, NullReply } from "../RESP/types";

export default {
  parseCommand(parser: CommandParser, key: RedisArgument) {
    parser.push("DIGEST");
    parser.pushKey(key);
  },
  transformReply: undefined as unknown as () => BlobStringReply | NullReply,
} as const satisfies Command;
