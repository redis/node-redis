import { CommandParser } from '../client/parser';
import { ArrayReply, BlobStringReply, MapReply, NumberReply, TypeMapping, UnwrapReply, Command } from '../RESP/types';
import { RedisVariadicArgument, transformTuplesReply } from './generic-transformers';

export default {
  IS_READ_ONLY: true,
  /**
   * Constructs the PUBSUB SHARDNUMSUB command
   *
   * @param parser - The command parser
   * @param channels - Optional shard channel names to get subscription count for
   * @see https://redis.io/commands/pubsub-shardnumsub/
   */
  parseCommand(parser: CommandParser, channels?: RedisVariadicArgument) {
    parser.push('PUBSUB', 'SHARDNUMSUB');

    if (channels) {
      parser.pushVariadic(channels);
    }
  },
  /**
   * Transforms the PUBSUB SHARDNUMSUB reply, honoring the MAP type mapping.
   *
   * The reply is a flat [channel, count, ...] array in both RESP2 and RESP3,
   * so it is transformed the same way in both protocol versions.
   *
   * @param rawReply - The raw reply from Redis
   * @param preserve - Preserve options (unused)
   * @param typeMapping - Type mapping to apply to the map
   * @returns The transformed reply based on the configured MAP type mapping
   */
  transformReply(
    rawReply: UnwrapReply<ArrayReply<BlobStringReply | NumberReply>>,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches TransformReply contract
    preserve?: any,
    typeMapping?: TypeMapping
  ): MapReply<BlobStringReply, NumberReply> {
    return transformTuplesReply<BlobStringReply>(
      rawReply as unknown as ArrayReply<BlobStringReply>,
      preserve,
      typeMapping
    ) as unknown as MapReply<BlobStringReply, NumberReply>;
  }
} as const satisfies Command;
