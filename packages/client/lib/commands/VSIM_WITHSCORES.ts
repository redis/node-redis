import {
  ArrayReply,
  BlobStringReply,
  Command,
  DoubleReply,
  MapReply,
  TypeMapping,
  UnwrapReply
} from '../RESP/types';
import { transformDoubleReply, transformTuplesReply } from './generic-transformers';
import VSIM from './VSIM';

export default {
  parseCommand(...args: Parameters<typeof VSIM.parseCommand>) {
    const parser = args[0];

    VSIM.parseCommand(...args);
    parser.push('WITHSCORES');
  },
  transformReply: {
    2: (reply: UnwrapReply<ArrayReply<BlobStringReply>>, preserve?: unknown, typeMapping?: TypeMapping) => {
      const tuples = reply.map((value, i) =>
        i % 2 === 0 ? value : transformDoubleReply[2](value, preserve, typeMapping)
      );

      return transformTuplesReply(
        tuples as unknown as ArrayReply<BlobStringReply | DoubleReply>,
        preserve,
        typeMapping
      ) as MapReply<BlobStringReply, DoubleReply>;
    },
    3: undefined as unknown as () => MapReply<BlobStringReply, DoubleReply>
  }
} as const satisfies Command;
