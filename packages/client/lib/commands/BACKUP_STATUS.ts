import { CommandParser } from '../client/parser';
import { TuplesToMapReply, BlobStringReply, NumberReply, UnwrapReply, Resp2Reply, Command, TypeMapping, ArrayReply } from '../RESP/types';
import { transformTuplesReply } from './generic-transformers';

export type BackupState = 'idle' | 'pending' | 'snapshotting' | 'incrementing' | 'sealed' | 'failed';

export type BackupStatusReply = TuplesToMapReply<[
  [BlobStringReply<'state'>, BlobStringReply<BackupState>],
  [BlobStringReply<'error'>, BlobStringReply],
  [BlobStringReply<'start_time'>, NumberReply],
  [BlobStringReply<'end_time'>, NumberReply]
]>;

/**
 * Returns the state of the current backup, its error message if it failed,
 * and its start and end times.
 */
export default {
  parseCommand(parser: CommandParser) {
    parser.push('BACKUP', 'STATUS');
  },
  transformReply: {
    2: (
      reply: UnwrapReply<Resp2Reply<BackupStatusReply>>,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches TransformReply contract
      preserve?: any,
      typeMapping?: TypeMapping
    ) => transformTuplesReply(
      reply as unknown as ArrayReply<BlobStringReply>,
      preserve,
      typeMapping
    ) as unknown as BackupStatusReply,
    3: undefined as unknown as () => BackupStatusReply
  }
} as const satisfies Command;
