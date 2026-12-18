import { CommandParser } from '../client/parser';
import { Command, TuplesToMapReply, BlobStringReply, NullReply, NumberReply, MapReply, Resp2Reply, UnwrapReply, TypeMapping, ArrayReply } from '../RESP/types';
import { transformTuplesReply } from './generic-transformers';

type RunningScript = NullReply | TuplesToMapReply<[
  [BlobStringReply<'name'>, BlobStringReply],
  [BlobStringReply<'command'>, BlobStringReply],
  [BlobStringReply<'duration_ms'>, NumberReply]
]>;

type Engine = TuplesToMapReply<[
  [BlobStringReply<'libraries_count'>, NumberReply],
  [BlobStringReply<'functions_count'>, NumberReply]
]>;

type Engines = MapReply<BlobStringReply, Engine>;

type FunctionStatsReply = TuplesToMapReply<[
  [BlobStringReply<'running_script'>, RunningScript],
  [BlobStringReply<'engines'>, Engines]
]>;

type FunctionStatsResp2Reply = {
  running_script: null | {
    name: BlobStringReply;
    command: BlobStringReply;
    duration_ms: NumberReply;
  };
  engines: Record<string, {
    libraries_count: NumberReply;
    functions_count: NumberReply;
  }>;
};

export default {
  IS_READ_ONLY: true,
  parseCommand(parser: CommandParser) {
    parser.push('FUNCTION', 'STATS');
  },
  transformReply: {
    2: (
      reply: UnwrapReply<Resp2Reply<FunctionStatsReply>>,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches TransformReply contract
      preserve?: any,
      typeMapping?: TypeMapping
    ) => {
      const toMap = (tuples: Array<unknown>) => transformTuplesReply(
        tuples as unknown as ArrayReply<BlobStringReply>,
        preserve,
        typeMapping
      );

      const tuples = [...(reply as unknown as Array<unknown>)];
      for (let i = 0; i < tuples.length; i += 2) {
        const key = tuples[i]?.toString(),
          value = tuples[i + 1];
        if (!Array.isArray(value)) continue;

        if (key === 'running_script') {
          tuples[i + 1] = toMap(value);
        } else if (key === 'engines') {
          const engines = [...value];
          for (let j = 1; j < engines.length; j += 2) {
            engines[j] = toMap(engines[j] as Array<unknown>);
          }
          tuples[i + 1] = toMap(engines);
        }
      }

      return toMap(tuples) as unknown as FunctionStatsResp2Reply;
    },
    3: undefined as unknown as () => FunctionStatsReply
  }
} as const satisfies Command;
