import { CommandParser } from '../client/parser';
import { BlobStringReply, NullReply, Command } from '../RESP/types';

export default {
  // Keyless read: replica-safe, but the metadata-derived isReplicaSafe
  // returns false for keyless commands, so opt in explicitly (restores the
  // pre-derivation master behavior).
  IS_READ_ONLY: true,
  parseCommand(parser: CommandParser) {
    parser.push('RANDOMKEY');
  },
  transformReply: undefined as unknown as () => BlobStringReply | NullReply
} as const satisfies Command;
