import { CommandParser } from '../client/parser';
import { RedisArgument, ArrayReply, TuplesReply, BlobStringReply, DoubleReply, NullReply, UnwrapReply, Command, TypeMapping } from '../RESP/types';
import { RedisVariadicArgument } from './generic-transformers';
import { parseGeoDouble } from './GEOSEARCH_WITH';

type CoordinateReply = BlobStringReply | DoubleReply;

export default {
  parseCommand(parser: CommandParser, key: RedisArgument, member: RedisVariadicArgument) {
    parser.push('GEOPOS');
    parser.pushKey(key);
    parser.pushVariadic(member);
  },
  transformReply(
    reply: UnwrapReply<ArrayReply<TuplesReply<[CoordinateReply, CoordinateReply]> | NullReply>>,
    _preserve?: unknown,
    typeMapping?: TypeMapping
  ) {
    return reply.map(item => {
      const unwrapped = item as unknown as UnwrapReply<typeof item>;
      return unwrapped === null ? null : {
        longitude: parseGeoDouble(unwrapped[0], typeMapping),
        latitude: parseGeoDouble(unwrapped[1], typeMapping)
      };
    });
  }
} as const satisfies Command;
