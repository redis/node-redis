import { CommandParser } from '../client/parser';
import { RedisArgument, ArrayReply, TuplesToMapReply, BlobStringReply, NumberReply, UnwrapReply, Resp2Reply, Command, TypeMapping } from '../RESP/types';
import { transformTuplesReply } from './generic-transformers';

/**
 * Reply structure for XINFO CONSUMERS command
 * 
 * @property name - Name of the consumer
 * @property pending - Number of pending messages for this consumer
 * @property idle - Idle time in milliseconds
 * @property inactive - Time in milliseconds since last interaction (Redis 7.2+)
 */
export type XInfoConsumersReply = ArrayReply<TuplesToMapReply<[
  [BlobStringReply<'name'>, BlobStringReply],
  [BlobStringReply<'pending'>, NumberReply],
  [BlobStringReply<'idle'>, NumberReply],
  /** added in 7.2 */
  [BlobStringReply<'inactive'>, NumberReply]
]>>;

export default {
  parseCommand(parser: CommandParser, key: RedisArgument, group: RedisArgument) {
    parser.push('XINFO', 'CONSUMERS');
    parser.pushKey(key);
    parser.push(group);
  },
  transformReply: {
    /**
     * Transforms RESP2 reply into a structured consumer information array
     * 
     * @param reply - Raw RESP2 reply from Redis
     * @returns Array of consumer information objects
     */
    2: (
      reply: UnwrapReply<Resp2Reply<XInfoConsumersReply>>,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches TransformReply contract
      preserve?: any,
      typeMapping?: TypeMapping
    ) => {
      return reply.map(consumer => transformTuplesReply(
        consumer as unknown as ArrayReply<BlobStringReply>,
        preserve,
        typeMapping
      )) as unknown as XInfoConsumersReply;
    },
    3: undefined as unknown as () => XInfoConsumersReply
  }
} as const satisfies Command;
