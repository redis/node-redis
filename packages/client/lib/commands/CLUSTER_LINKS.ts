import { CommandParser } from '../client/parser';
import { ArrayReply, TuplesToMapReply, BlobStringReply, NumberReply, UnwrapReply, Resp2Reply, Command, TypeMapping } from '../RESP/types';
import { transformTuplesReply } from './generic-transformers';

type ClusterLinksReply = ArrayReply<TuplesToMapReply<[
  [BlobStringReply<'direction'>, BlobStringReply],
  [BlobStringReply<'node'>, BlobStringReply],
  [BlobStringReply<'create-time'>, NumberReply],
  [BlobStringReply<'events'>, BlobStringReply],
  [BlobStringReply<'send-buffer-allocated'>, NumberReply],
  [BlobStringReply<'send-buffer-used'>, NumberReply],
]>>;

export default {
  IS_READ_ONLY: true,
  parseCommand(parser: CommandParser) {
    parser.push('CLUSTER', 'LINKS');
  },
  transformReply: {
    2: (
      reply: UnwrapReply<Resp2Reply<ClusterLinksReply>>,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches TransformReply contract
      preserve?: any,
      typeMapping?: TypeMapping
    ) => reply.map(link => transformTuplesReply(
      link as unknown as ArrayReply<BlobStringReply>,
      preserve,
      typeMapping
    )) as unknown as ClusterLinksReply,
    3: undefined as unknown as () => ClusterLinksReply
  }
} as const satisfies Command;
