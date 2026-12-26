import { CommandParser } from '../client/parser';
import { Command } from '../RESP/types';
import { RedisVariadicArgument } from './generic-transformers';
import SMEMBERS from './SMEMBERS';

export default {
  parseCommand(parser: CommandParser, keys: RedisVariadicArgument) {
    parser.push('SINTER');
    parser.pushKeys(keys);
  },
  transformReply: SMEMBERS.transformReply
} as const satisfies Command;
