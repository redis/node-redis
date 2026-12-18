import { CommandParser } from '../client/parser';
import { ArrayReply, BlobStringReply, Command, TypeMapping } from '../RESP/types';
import { transformTuplesReply } from './generic-transformers';

type RawHistogram = [string, number, string, number[]];

type Histogram = Record<string, {
  calls: number;
  histogram_usec: Record<string, number>;
}>;

export default {
  IS_READ_ONLY: true,
  parseCommand(parser: CommandParser, ...commands: string[]) {
    const args = ['LATENCY', 'HISTOGRAM'];
    if (commands.length !== 0) {
      args.push(...commands);
    }
    parser.push(...args);
  },
  transformReply: {
    2: (reply: (string | RawHistogram)[], preserve?: unknown, typeMapping?: TypeMapping): Histogram => {
      const tuples: Array<unknown> = [];
      for (let i = 0; i < reply.length; i += 2) {
        const histogram = reply[i + 1] as RawHistogram;
        const entryTuples = [
          histogram[0],
          histogram[1],
          histogram[2],
          transformTuplesReply(histogram[3] as unknown as ArrayReply<BlobStringReply>, preserve, typeMapping),
        ];
        tuples.push(
          reply[i],
          transformTuplesReply(entryTuples as unknown as ArrayReply<BlobStringReply>, preserve, typeMapping),
        );
      }
      return transformTuplesReply(tuples as unknown as ArrayReply<BlobStringReply>, preserve, typeMapping) as unknown as Histogram;
    },
    3: undefined as unknown as () => Histogram,
  }
} as const satisfies Command;
