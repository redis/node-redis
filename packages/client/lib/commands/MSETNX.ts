import { CommandParser } from '../client/parser';
import { NumberReply, Command } from '../RESP/types';
import { MSetArguments, parseMSetArguments } from './MSET';

export default {
  parseCommand(parser: CommandParser, toSet: MSetArguments) {
    parser.push('MSETNX');
    return parseMSetArguments(parser, toSet);
  },
  transformReply: undefined as unknown as () => NumberReply<0 | 1>
} as const satisfies Command;
