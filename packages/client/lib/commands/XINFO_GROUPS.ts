import { CommandParser } from '../client/parser';
import { RedisArgument, ArrayReply, TuplesToMapReply, BlobStringReply, NumberReply, NullReply, UnwrapReply, Resp2Reply, Command, TypeMapping } from '../RESP/types';
import { transformTuplesReply } from './generic-transformers';

/**
 * Reply structure for XINFO GROUPS command containing information about consumer groups
 */
export type XInfoGroupsReply = ArrayReply<TuplesToMapReply<[
  [BlobStringReply<'name'>, BlobStringReply],
  [BlobStringReply<'consumers'>, NumberReply],
  [BlobStringReply<'pending'>, NumberReply],
  [BlobStringReply<'last-delivered-id'>, BlobStringReply],
  /** added in 7.0 */
  [BlobStringReply<'entries-read'>, NumberReply | NullReply],
  /** added in 7.0 */
  [BlobStringReply<'lag'>, NumberReply],
]>>;

export default {
  // The server metadata makes XINFO GROUPS look cacheable (readonly + keyed,
  // no tips), but consumer group changes (XREADGROUP, XACK, XGROUP ...) send
  // no invalidation, so a cached reply would keep stale `pending`, `lag` and
  // group lists until the stream itself is written.
  CACHEABLE: false,
  parseCommand(parser: CommandParser, key: RedisArgument) {
    parser.push('XINFO', 'GROUPS');
    parser.pushKey(key);
  },
  transformReply: {
    /**
     * Transforms RESP2 reply into a structured consumer group information array
     * 
     * @param reply - Raw RESP2 reply from Redis
     * @returns Array of consumer group information objects containing:
     *          name - Name of the consumer group
     *          consumers - Number of consumers in the group
     *          pending - Number of pending messages for the group
     *          last-delivered-id - ID of the last delivered message
     *          entries-read - Number of entries read in the group (Redis 7.0+)
     *          lag - Number of entries not read by the group (Redis 7.0+)
     */
    2: (
      reply: UnwrapReply<Resp2Reply<XInfoGroupsReply>>,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches TransformReply contract
      preserve?: any,
      typeMapping?: TypeMapping
    ) => {
      return reply.map(group => transformTuplesReply(
        group as unknown as ArrayReply<BlobStringReply>,
        preserve,
        typeMapping
      )) as unknown as XInfoGroupsReply;
    },
    3: undefined as unknown as () => XInfoGroupsReply
  }
} as const satisfies Command;
