import { CommandParser } from "@redis/client/dist/lib/client/parser";
import { TsIgnoreOptions } from "./ADD";
import { ArrayReply, BlobStringReply, DoubleReply, MapReply, NullReply, NumberReply, ReplyUnion, Resp2Reply, RespType, TuplesReply, TypeMapping, UnwrapReply } from "@redis/client/dist/lib/RESP/types";
import { RESP_TYPES } from "@redis/client";
import { RedisVariadicArgument, transformDoubleReply } from "@redis/client/dist/lib/commands/generic-transformers";

export function parseIgnoreArgument(parser: CommandParser, ignore?: TsIgnoreOptions) {
  if (ignore !== undefined) {
    parser.push('IGNORE', ignore.maxTimeDiff.toString(), ignore.maxValDiff.toString());
  }
}

export function parseRetentionArgument(parser: CommandParser, retention?: number) {
  if (retention !== undefined) {
    parser.push('RETENTION', retention.toString());
  }
}

export const TIME_SERIES_ENCODING = {
  COMPRESSED: 'COMPRESSED',
  UNCOMPRESSED: 'UNCOMPRESSED'
} as const;

export type TimeSeriesEncoding = typeof TIME_SERIES_ENCODING[keyof typeof TIME_SERIES_ENCODING];

export function parseEncodingArgument(parser: CommandParser, encoding?: TimeSeriesEncoding) {
  if (encoding !== undefined) {
    parser.push('ENCODING', encoding);
  }
}

export function parseChunkSizeArgument(parser: CommandParser, chunkSize?: number) {
  if (chunkSize !== undefined) {
    parser.push('CHUNK_SIZE', chunkSize.toString());
  }
}

export const TIME_SERIES_DUPLICATE_POLICIES = {
  BLOCK: 'BLOCK',
  FIRST: 'FIRST',
  LAST: 'LAST',
  MIN: 'MIN',
  MAX: 'MAX',
  SUM: 'SUM'
} as const;

export type TimeSeriesDuplicatePolicies = typeof TIME_SERIES_DUPLICATE_POLICIES[keyof typeof TIME_SERIES_DUPLICATE_POLICIES];

export function parseDuplicatePolicy(parser: CommandParser, duplicatePolicy?: TimeSeriesDuplicatePolicies) {
  if (duplicatePolicy !== undefined) {
    parser.push('DUPLICATE_POLICY', duplicatePolicy);
  }
}

export type Timestamp = number | Date | string;

export function transformTimestampArgument(timestamp: Timestamp): string {
  if (typeof timestamp === 'string') return timestamp;

  return (
    typeof timestamp === 'number' ?
      timestamp :
      timestamp.getTime()
  ).toString();
}

/**
 * Options shared by every `TS.RANGE`-family command, emitted in canonical order
 * before the optional `ALIGN`/`AGGREGATION` tail (which differs per command).
 */
export interface TsRangeCommonOptions {
  LATEST?: boolean;
  FILTER_BY_TS?: Array<Timestamp>;
  FILTER_BY_VALUE?: {
    min: number;
    max: number;
  };
  COUNT?: number;
}

/**
 * Pushes `fromTimestamp toTimestamp [LATEST] [FILTER_BY_TS ...] [FILTER_BY_VALUE ...] [COUNT ...]`,
 * the portion common to `TS.RANGE`, `TS.REVRANGE`, their multi-aggregation variants, and
 * `TS.NRANGE`/`TS.NREVRANGE`. Callers append their own `ALIGN`/`AGGREGATION` tail.
 */
export function parseRangeCommonArguments(
  parser: CommandParser,
  fromTimestamp: Timestamp,
  toTimestamp: Timestamp,
  options?: TsRangeCommonOptions
) {
  parser.push(
    transformTimestampArgument(fromTimestamp),
    transformTimestampArgument(toTimestamp)
  );

  if (options?.LATEST) {
    parser.push('LATEST');
  }

  if (options?.FILTER_BY_TS) {
    parser.push('FILTER_BY_TS');
    for (const timestamp of options.FILTER_BY_TS) {
      parser.push(transformTimestampArgument(timestamp));
    }
  }

  if (options?.FILTER_BY_VALUE) {
    parser.push(
      'FILTER_BY_VALUE',
      options.FILTER_BY_VALUE.min.toString(),
      options.FILTER_BY_VALUE.max.toString()
    );
  }

  if (options?.COUNT !== undefined) {
    parser.push('COUNT', options.COUNT.toString());
  }
}

/**
 * Pushes the bare `EXCLUDEEMPTY` flag for `TS.MRANGE`/`TS.MREVRANGE` when requested.
 * The flag omits matching series with an empty samples array from the reply. It is
 * not valid on single-key `TS.RANGE`/`TS.REVRANGE` nor combinable with `GROUPBY`.
 *
 * @since Redis 8.10
 */
export function parseExcludeEmptyArgument(parser: CommandParser, excludeEmpty?: boolean) {
  if (excludeEmpty) {
    parser.push('EXCLUDEEMPTY');
  }
}

export type Labels = {
  [label: string]: string;
};

export function parseLabelsArgument(parser: CommandParser, labels?: Labels) {
  if (labels) {
    parser.push('LABELS');

    for (const [label, value] of Object.entries(labels)) {
      parser.push(label, value);
    }
  }
}

export type SampleRawReply = TuplesReply<[timestamp: NumberReply, value: DoubleReply]>;

export const transformSampleReply = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches TransformReply contract
  2(reply: Resp2Reply<SampleRawReply>, preserve?: any, typeMapping?: TypeMapping) {
    const [ timestamp, value ] = reply as unknown as UnwrapReply<typeof reply>;
    return {
      timestamp,
      value: transformDoubleReply[2](value as unknown as BlobStringReply, preserve, typeMapping)
    };
  },
  3(reply: SampleRawReply) {
    const [ timestamp, value ] = reply as unknown as UnwrapReply<typeof reply>;
    return {
      timestamp,
      value
    };
  }
};

export const transformNullableSampleReply = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches TransformReply contract
  2(reply: Resp2Reply<TuplesReply<[]> | SampleRawReply>, preserve?: any, typeMapping?: TypeMapping) {
    if ((reply as unknown as UnwrapReply<typeof reply>).length === 0) return null;

    return transformSampleReply[2](reply as Resp2Reply<SampleRawReply>, preserve, typeMapping);
  },
  3(reply: TuplesReply<[]> | SampleRawReply) {
    if ((reply as unknown as UnwrapReply<typeof reply>).length === 0) return null;

    return transformSampleReply[3](reply as SampleRawReply);
  }
};

export type SamplesRawReply = ArrayReply<SampleRawReply>;

export const transformSamplesReply = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches TransformReply contract
  2(reply: Resp2Reply<SamplesRawReply>, preserve?: any, typeMapping?: TypeMapping) {
    return (reply as unknown as UnwrapReply<typeof reply>)
      .map(sample => transformSampleReply[2](sample, preserve, typeMapping));
  },
  3(reply: SamplesRawReply) {
    return (reply as unknown as UnwrapReply<typeof reply>)
      .map(sample => transformSampleReply[3](sample));
  }
};

export type MultiAggregationSampleRawReply = TuplesReply<[
  timestamp: NumberReply,
  ...values: Array<DoubleReply>
]>;

export const transformMultiAggregationSampleReply = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches TransformReply contract
  2(reply: Resp2Reply<MultiAggregationSampleRawReply>, preserve?: any, typeMapping?: TypeMapping) {
    const [ timestamp, ...values ] = reply as unknown as UnwrapReply<typeof reply>;
    return {
      timestamp,
      values: values.map(value => transformDoubleReply[2](value as unknown as BlobStringReply, preserve, typeMapping))
    };
  },
  3(reply: MultiAggregationSampleRawReply) {
    const [ timestamp, ...values ] = reply as unknown as UnwrapReply<typeof reply>;
    return {
      timestamp,
      values
    };
  }
};

export type MultiAggregationSamplesRawReply = ArrayReply<MultiAggregationSampleRawReply>;

export const transformMultiAggregationSamplesReply = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches TransformReply contract
  2(reply: Resp2Reply<MultiAggregationSamplesRawReply>, preserve?: any, typeMapping?: TypeMapping) {
    return (reply as unknown as UnwrapReply<typeof reply>)
      .map(sample => transformMultiAggregationSampleReply[2](sample, preserve, typeMapping));
  },
  3(reply: MultiAggregationSamplesRawReply) {
    return (reply as unknown as UnwrapReply<typeof reply>)
      .map(sample => transformMultiAggregationSampleReply[3](sample));
  }
};

/**
 * A single timestamp-major pivot row as returned by `TS.NRANGE` / `TS.NREVRANGE`:
 * `[timestamp, [value_for_key_0, value_for_key_1, ...]]`. The value array preserves
 * the input key order; a missing cell is surfaced as `NaN`.
 */
export type PivotSampleRawReply = TuplesReply<[
  timestamp: NumberReply,
  values: ArrayReply<DoubleReply>
]>;

export type PivotSamplesRawReply = ArrayReply<PivotSampleRawReply>;

export const transformPivotSamplesReply = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches TransformReply contract
  2(reply: Resp2Reply<PivotSamplesRawReply>, preserve?: any, typeMapping?: TypeMapping) {
    return (reply as unknown as UnwrapReply<typeof reply>).map(sample => {
      const [ timestamp, values ] = sample as unknown as UnwrapReply<typeof sample>;
      const unwrappedValues = values as unknown as UnwrapReply<typeof values>;
      return {
        timestamp,
        values: unwrappedValues.map(value => transformDoubleReply[2](value as unknown as BlobStringReply, preserve, typeMapping))
      };
    });
  },
  3(reply: PivotSamplesRawReply) {
    return (reply as unknown as UnwrapReply<typeof reply>).map(sample => {
      const [ timestamp, values ] = sample as unknown as UnwrapReply<typeof sample>;
      return {
        timestamp,
        values
      };
    });
  }
};

// TODO: move to @redis/client?
export function resp2MapToValue<
  RAW_VALUE extends TuplesReply<[key: BlobStringReply, ...rest: Array<ReplyUnion>]>,
  TRANSFORMED
>(
  wrappedReply: ArrayReply<RAW_VALUE>,
  parseFunc: (rawValue: UnwrapReply<RAW_VALUE>) => TRANSFORMED,
  typeMapping?: TypeMapping
): MapReply<BlobStringReply, TRANSFORMED> {
  const reply = wrappedReply as unknown as UnwrapReply<typeof wrappedReply>;
  switch (typeMapping?.[RESP_TYPES.MAP]) {
    case Map: {
      const ret = new Map<string, TRANSFORMED>();
      for (const wrappedTuple of reply) {
        const tuple = wrappedTuple as unknown as UnwrapReply<typeof wrappedTuple>;
        const key = tuple[0] as unknown as UnwrapReply<typeof tuple[0]>;
        ret.set(key.toString(), parseFunc(tuple));
      }
      return ret as never;
    }
    case Array: {
      // Flat [key, value, key, value, ...] to match the RESP3 MAP-as-Array shape
      const ret: Array<BlobStringReply | TRANSFORMED> = [];
      for (const wrappedTuple of reply) {
        const tuple = wrappedTuple as unknown as UnwrapReply<typeof wrappedTuple>;
        ret.push(tuple[0], parseFunc(tuple));
      }
      return ret as never;
    }
    default: {
      const ret: Record<string, TRANSFORMED> = {};
      for (const wrappedTuple of reply) {
        const tuple = wrappedTuple as unknown as UnwrapReply<typeof wrappedTuple>;
        const key = tuple[0] as unknown as UnwrapReply<typeof tuple[0]>;
        ret[key.toString()] = parseFunc(tuple);
      }
      return ret as never;
    }
  }
}

export function resp3MapToValue<
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- generic over arbitrary RespType
  RAW_VALUE extends RespType<any, any, any, any>, // TODO: simplify types
  TRANSFORMED
>(
  wrappedReply: MapReply<BlobStringReply, RAW_VALUE>,
  parseFunc: (rawValue: UnwrapReply<RAW_VALUE>) => TRANSFORMED
): MapReply<BlobStringReply, TRANSFORMED> {
  const reply = wrappedReply as unknown as UnwrapReply<typeof wrappedReply>;
  if (reply instanceof Array) {
    for (let i = 1; i < reply.length; i += 2) {
      (reply[i] as unknown as TRANSFORMED) = parseFunc(reply[i] as unknown as UnwrapReply<RAW_VALUE>);
    }
  } else if (reply instanceof Map) {
    for (const [key, value] of reply.entries()) {
      (reply as unknown as Map<BlobStringReply, TRANSFORMED>).set(
        key,
        parseFunc(value as unknown as UnwrapReply<typeof value>)
      );
    }
  } else {
    for (const [key, value] of Object.entries(reply)) {
      (reply[key] as unknown as TRANSFORMED) = parseFunc(value as unknown as UnwrapReply<typeof value>);
    }
  }
  return reply as never;
}

export function parseSelectedLabelsArguments(
  parser: CommandParser,
  selectedLabels: RedisVariadicArgument
) {
  parser.push('SELECTED_LABELS');
  parser.pushVariadic(selectedLabels);
}

/**
 * Pushes the optional `FILTER filterExpr [filterExpr ...]` tail shared by the
 * `TS.QUERYLABELS` forms. Omitting `filter` queries all indexed series; passing
 * an explicitly empty array is a local usage error rather than a silent widen to
 * all series (the server also rejects a bare `FILTER` token). Expressions are
 * sent verbatim — not parsed, reordered, or deduplicated.
 */
export function parseQueryLabelsFilterArgument(
  parser: CommandParser,
  filter?: RedisVariadicArgument
) {
  if (filter === undefined) return;

  if (Array.isArray(filter) && filter.length === 0) {
    throw new Error('FILTER was given an empty filter expression list; omit it to query all indexed series');
  }

  parser.push('FILTER');
  parser.pushVariadic(filter);
}

export type RawLabelValue = BlobStringReply | NullReply;

export type RawLabels<T extends RawLabelValue> = ArrayReply<TuplesReply<[
  label: BlobStringReply,
  value: T
]>>;

export function transformRESP2Labels<T extends RawLabelValue>(
  labels: RawLabels<T>,
  typeMapping?: TypeMapping
): MapReply<BlobStringReply, T> {
  const unwrappedLabels = labels as unknown as UnwrapReply<typeof labels>;
  switch (typeMapping?.[RESP_TYPES.MAP]) {
    case Map: {
      const map = new Map<string, T>();
      for (const tuple of unwrappedLabels) {
        const [key, value] = tuple as unknown as UnwrapReply<typeof tuple>;
        const unwrappedKey = key as unknown as UnwrapReply<typeof key>;
        map.set(unwrappedKey.toString(), value);
      }
      return map as never;
    }

    case Array:
      return unwrappedLabels.flat() as never;

    case Object:
    default: {
      const labelsObject: Record<string, T> = {};
      for (const tuple of unwrappedLabels) {
        const [key, value] = tuple as unknown as UnwrapReply<typeof tuple>;
        const unwrappedKey = key as unknown as UnwrapReply<typeof key>;
        labelsObject[unwrappedKey.toString()] = value;
      }
      return labelsObject as never;
    }
  }
}

export function transformRESP2LabelsWithSources<T extends RawLabelValue>(
  labels: RawLabels<T>,
  typeMapping?: TypeMapping
) {
  const unwrappedLabels = labels as unknown as UnwrapReply<typeof labels>;
  const to = unwrappedLabels.length - 2; // ignore __reducer__ and __source__
  let transformedLabels: MapReply<BlobStringReply, T>;
  switch (typeMapping?.[RESP_TYPES.MAP]) {
    case Map: {
      const map = new Map<string, T>();
      for (let i = 0; i < to; i++) {
        const [key, value] = unwrappedLabels[i] as unknown as UnwrapReply<typeof unwrappedLabels[number]>;
        const unwrappedKey = key as unknown as UnwrapReply<typeof key>;
        map.set(unwrappedKey.toString(), value);
      }
      transformedLabels = map as never;
      break;
    }

    case Array:
      transformedLabels = unwrappedLabels.slice(0, to).flat() as never;
      break;

    case Object:
    default: {
      const labelsObject: Record<string, T> = {};
      for (let i = 0; i < to; i++) {
        const [key, value] = unwrappedLabels[i] as unknown as UnwrapReply<typeof unwrappedLabels[number]>;
        const unwrappedKey = key as unknown as UnwrapReply<typeof key>;
        labelsObject[unwrappedKey.toString()] = value;
      }
      transformedLabels = labelsObject as never;
      break;
    }
  }

  const sourcesTuple = unwrappedLabels[unwrappedLabels.length - 1];
  const unwrappedSourcesTuple = sourcesTuple as unknown as UnwrapReply<typeof sourcesTuple>;
  // the __source__ label will never be null
  const transformedSources = transformRESP2Sources(unwrappedSourcesTuple[1] as BlobStringReply);

  return {
    labels: transformedLabels,
    sources: transformedSources
  };
}

function transformRESP2Sources(sourcesRaw: BlobStringReply) {
  // if a label contains "," this function will produce incorrcet results..
  // there is not much we can do about it, and we assume most users won't be using "," in their labels..

  const unwrappedSources = sourcesRaw as unknown as UnwrapReply<typeof sourcesRaw>;
  if (typeof unwrappedSources === 'string') {
    return unwrappedSources.split(',');
  }

  const indexOfComma = unwrappedSources.indexOf(',');
  if (indexOfComma === -1) {
    return [unwrappedSources];
  }

  const sourcesArray = [
    unwrappedSources.subarray(0, indexOfComma)
  ];

  let previousComma = indexOfComma + 1;
  while (true) {
    const indexOf = unwrappedSources.indexOf(',', previousComma);
    if (indexOf === -1) {
      sourcesArray.push(
        unwrappedSources.subarray(previousComma)
      );
      break;
    }

    const source = unwrappedSources.subarray(
      previousComma,
      indexOf
    );
    sourcesArray.push(source);
    previousComma = indexOf + 1;
  }

  return sourcesArray;
}
