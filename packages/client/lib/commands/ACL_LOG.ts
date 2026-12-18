import { CommandParser } from '../client/parser';
import { ArrayReply, TuplesToMapReply, BlobStringReply, NumberReply, DoubleReply, UnwrapReply, Resp2Reply, Command, TypeMapping } from '../RESP/types';
import { transformDoubleReply, transformTuplesReply } from './generic-transformers';

export type AclLogReply = ArrayReply<TuplesToMapReply<[
  [BlobStringReply<'count'>, NumberReply],
  [BlobStringReply<'reason'>, BlobStringReply],
  [BlobStringReply<'context'>, BlobStringReply],
  [BlobStringReply<'object'>, BlobStringReply],
  [BlobStringReply<'username'>, BlobStringReply],
  [BlobStringReply<'age-seconds'>, DoubleReply],
  [BlobStringReply<'client-info'>, BlobStringReply],
  /** added in 7.0 */
  [BlobStringReply<'entry-id'>, NumberReply],
  /** added in 7.0 */
  [BlobStringReply<'timestamp-created'>, NumberReply],
  /** added in 7.0 */
  [BlobStringReply<'timestamp-last-updated'>, NumberReply]
]>>;

export default {
  IS_READ_ONLY: true,
  parseCommand(parser: CommandParser, count?: number) {
    parser.push('ACL', 'LOG');
    if (count != undefined) {
      parser.push(count.toString());
    }
  },
  transformReply: {
    2: (reply: UnwrapReply<Resp2Reply<AclLogReply>>, preserve?: unknown, typeMapping?: TypeMapping) => {
      return reply.map(item => {
        const tuples = [...(item as unknown as Array<unknown>)];
        for (let i = 0; i < tuples.length; i += 2) {
          if (String(tuples[i]) === 'age-seconds') {
            tuples[i + 1] = transformDoubleReply[2](tuples[i + 1] as BlobStringReply, preserve, typeMapping);
          }
        }

        return transformTuplesReply(tuples as unknown as ArrayReply<BlobStringReply>, preserve, typeMapping);
      }) as unknown as AclLogReply;
    },
    3: undefined as unknown as () => AclLogReply
  }
} as const satisfies Command;
