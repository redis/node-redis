import { CommandParser } from '../client/parser';
import { RedisArgument, Command, UnwrapReply, Resp2Reply, TuplesToMapReply, SimpleStringReply, NumberReply, NullReply, ArrayReply, TypeMapping } from '../RESP/types';
import { transformTuplesReply } from './generic-transformers';

export type VInfoReplyMap = TuplesToMapReply<[
  [SimpleStringReply<'quant-type'>, SimpleStringReply],
  [SimpleStringReply<'vector-dim'>, NumberReply],
  [SimpleStringReply<'size'>, NumberReply],
  [SimpleStringReply<'max-level'>, NumberReply],
  [SimpleStringReply<'vset-uid'>, NumberReply],
  [SimpleStringReply<'hnsw-max-node-uid'>, NumberReply],
]>;

export default {
  /**
   * Retrieve metadata and internal details about a vector set, including size, dimensions, quantization type, and graph structure
   *
   * @param parser - The command parser
   * @param key - The key of the vector set
   * @see https://redis.io/commands/vinfo/
   */
  parseCommand(parser: CommandParser, key: RedisArgument) {
    parser.push('VINFO');
    parser.pushKey(key);
  },
  transformReply: {
    /**
     * Transforms the flat RESP2 reply, honoring the MAP type mapping.
     *
     * The reply is a flat [field, value, ...] array in RESP2, so it is
     * transformed with the shared `transformTuplesReply` helper, like other
     * flat-array map replies (HGETALL, CONFIG GET, ...). On RESP3 the server
     * sends a proper map reply, which the decoder already transforms according
     * to the type mapping.
     */
    2: (
      reply: UnwrapReply<Resp2Reply<VInfoReplyMap> | NullReply>,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches TransformReply contract
      preserve?: any,
      typeMapping?: TypeMapping
    ): VInfoReplyMap | null => {
      if (reply === null) return null;

      return transformTuplesReply<SimpleStringReply>(
        reply as unknown as ArrayReply<SimpleStringReply>,
        preserve,
        typeMapping
      ) as unknown as VInfoReplyMap;
    },
    3: undefined as unknown as () => VInfoReplyMap | NullReply
  }
} as const satisfies Command;
