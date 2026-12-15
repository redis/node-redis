import { CommandParser } from '@redis/client/dist/lib/client/parser';
import { RedisArgument, MapReply, BlobStringReply, ArrayReply, UnwrapReply, Command, TypeMapping } from '@redis/client/dist/lib/RESP/types';
import { transformTuplesReply } from '@redis/client/dist/lib/commands/generic-transformers';

export default {
  // Keyless read: replica-safe, but the metadata-derived isReplicaSafe
  // returns false for keyless commands, so opt in explicitly (restores the
  // pre-derivation master behavior).
  IS_READ_ONLY: true,
  parseCommand(parser: CommandParser, index: RedisArgument) {
    parser.push('FT.SYNDUMP', index);
  },
  transformReply: {
    2: (
      reply: UnwrapReply<ArrayReply<BlobStringReply | ArrayReply<BlobStringReply>>>,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches TransformReply contract
      preserve?: any,
      typeMapping?: TypeMapping
    ) => {
      return transformTuplesReply(
        reply as unknown as ArrayReply<BlobStringReply>,
        preserve,
        typeMapping
      ) as unknown as MapReply<BlobStringReply, ArrayReply<BlobStringReply>>;
    },
    3: undefined as unknown as () => MapReply<BlobStringReply, ArrayReply<BlobStringReply>>
  }
} as const satisfies Command;
