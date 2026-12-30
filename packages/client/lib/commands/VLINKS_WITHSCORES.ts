import { ArrayReply, BlobStringReply, Command, DoubleReply, MapReply, NullReply, TypeMapping } from '../RESP/types';
import { transformDoubleReply, transformTuplesReply } from './generic-transformers';
import VLINKS from './VLINKS';

function transformVLinksWithScoresReply(
  reply: Array<Array<BlobStringReply>> | null,
  preserve?: unknown,
  typeMapping?: TypeMapping
): Array<MapReply<BlobStringReply, DoubleReply>> | null {
  if (reply === null) return null;

  return reply.map(layer => {
    // Each layer contains alternating element names and scores
    const tuples = layer.map((value, i) =>
      i % 2 === 0 ? value : transformDoubleReply[2](value, preserve, typeMapping)
    );

    return transformTuplesReply(
      tuples as unknown as ArrayReply<BlobStringReply | DoubleReply>,
      preserve,
      typeMapping
    ) as MapReply<BlobStringReply, DoubleReply>;
  });
}

export default {
  parseCommand(...args: Parameters<typeof VLINKS.parseCommand>) {
    const parser = args[0];

    VLINKS.parseCommand(...args);
    parser.push('WITHSCORES');
  },
  transformReply: {
    2: transformVLinksWithScoresReply,
    3: undefined as unknown as () => Array<MapReply<BlobStringReply, DoubleReply>> | NullReply
  }
} as const satisfies Command;
