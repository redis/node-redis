import { CommandParser } from '../client/parser';
import { RedisArgument, Command } from '../RESP/types';
import { transformNullableDoubleReply } from './generic-transformers';
import { GeoUnits } from './GEOSEARCH';

export default {
  parseCommand(parser: CommandParser,
    key: RedisArgument,
    member1: RedisArgument,
    member2: RedisArgument,
    unit?: GeoUnits
  ) {
    parser.push('GEODIST');
    parser.pushKey(key);
    parser.push(member1, member2);

    if (unit) {
      parser.push(unit);
    }
  },
  // GEODIST returns a bulk string for distances on both RESP2 and RESP3.
  transformReply: transformNullableDoubleReply[2]
} as const satisfies Command;
