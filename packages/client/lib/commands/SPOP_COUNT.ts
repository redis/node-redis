import { CommandParser } from '../client/parser';
import { RedisArgument, Command } from '../RESP/types';
import SMEMBERS from './SMEMBERS';

export default {
  parseCommand(parser: CommandParser, key: RedisArgument, count: number) {
    parser.push('SPOP');
    parser.pushKey(key);
    parser.push(count.toString());
  },
  transformReply: SMEMBERS.transformReply
} as const satisfies Command;
