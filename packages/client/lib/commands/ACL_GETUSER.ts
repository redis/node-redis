import { CommandParser } from '../client/parser';
import { RedisArgument, TuplesToMapReply, BlobStringReply, ArrayReply, SetReply, UnwrapReply, Resp2Reply, Command, NullReply, TypeMapping } from '../RESP/types';
import { isNullReply, transformTuplesReply } from './generic-transformers';

type AclUser = TuplesToMapReply<[
  [BlobStringReply<'flags'>, SetReply<BlobStringReply>],
  [BlobStringReply<'passwords'>, ArrayReply<BlobStringReply>],
  [BlobStringReply<'commands'>, BlobStringReply],
  /** changed to BlobStringReply in 7.0 */
  [BlobStringReply<'keys'>, ArrayReply<BlobStringReply> | BlobStringReply],
  /** added in 6.2, changed to BlobStringReply in 7.0 */
  [BlobStringReply<'channels'>, ArrayReply<BlobStringReply> | BlobStringReply],
  /** added in 7.0 */
  [BlobStringReply<'selectors'>, ArrayReply<TuplesToMapReply<[
    [BlobStringReply<'commands'>, BlobStringReply],
    [BlobStringReply<'keys'>, BlobStringReply],
    [BlobStringReply<'channels'>, BlobStringReply]
  ]>>],
]>;

// On RESP2 the flags arrive as an array, which the SET type mapping does not convert
type AclUserResp2 = TuplesToMapReply<[
  [BlobStringReply<'flags'>, ArrayReply<BlobStringReply>],
  [BlobStringReply<'passwords'>, ArrayReply<BlobStringReply>],
  [BlobStringReply<'commands'>, BlobStringReply],
  [BlobStringReply<'keys'>, ArrayReply<BlobStringReply> | BlobStringReply],
  [BlobStringReply<'channels'>, ArrayReply<BlobStringReply> | BlobStringReply],
  [BlobStringReply<'selectors'>, ArrayReply<TuplesToMapReply<[
    [BlobStringReply<'commands'>, BlobStringReply],
    [BlobStringReply<'keys'>, BlobStringReply],
    [BlobStringReply<'channels'>, BlobStringReply]
  ]>>],
]>;

export default {
  IS_READ_ONLY: true,
  parseCommand(parser: CommandParser, username: RedisArgument) {
    parser.push('ACL', 'GETUSER', username);
  },
  transformReply: {
    // NullReply when the user does not exist
    2: (
      reply: UnwrapReply<Resp2Reply<AclUser>> | NullReply,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches TransformReply contract
      preserve?: any,
      typeMapping?: TypeMapping
    ) => {
      if (isNullReply(reply)) return reply;

      const tuples = [...(reply as unknown as Array<unknown>)];
      for (let i = 0; i < tuples.length; i += 2) {
        if (tuples[i]?.toString() === 'selectors' && Array.isArray(tuples[i + 1])) {
          tuples[i + 1] = (tuples[i + 1] as Array<unknown>).map(selector => transformTuplesReply(
            selector as ArrayReply<BlobStringReply>,
            preserve,
            typeMapping
          ));
        }
      }

      return transformTuplesReply(
        tuples as unknown as ArrayReply<BlobStringReply>,
        preserve,
        typeMapping
      ) as unknown as AclUserResp2;
    },
    3: undefined as unknown as () => AclUser | NullReply
  }
} as const satisfies Command;
