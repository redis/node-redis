import { CommandParser } from '@redis/client/dist/lib/client/parser';
import { RedisArgument, Command } from '@redis/client/dist/lib/RESP/types';
import {
  Timestamp,
  transformTimestampArgument,
  TsRangeCommonOptions,
  parseRangeCommonArguments,
  MultiAggregationSamplesRawReply,
  transformMultiAggregationSamplesReply
} from './helpers';
import { TimeSeriesAggregationType } from './CREATERULE';
import { Resp2Reply, TypeMapping } from '@redis/client/dist/lib/RESP/types';
import { TimeSeriesBucketTimestamp } from './RANGE';

export type TimeSeriesAggregationTypeList = [TimeSeriesAggregationType, ...Array<TimeSeriesAggregationType>];

export interface TsRangeMultiAggrOptions extends TsRangeCommonOptions {
  ALIGN?: Timestamp;
  AGGREGATION: {
    types: TimeSeriesAggregationTypeList;
    timeBucket: Timestamp;
    BUCKETTIMESTAMP?: TimeSeriesBucketTimestamp;
    EMPTY?: boolean;
  };
}

/**
 * `TS.MRANGE`/`TS.MREVRANGE` multi-aggregation (non-`GROUPBY`) options: the
 * multi-aggregation range options plus the multi-range-only `EXCLUDEEMPTY` flag.
 */
export interface TsMRangeMultiAggrOptions extends TsRangeMultiAggrOptions {
  /**
   * Omit matching series whose reported samples array is empty from the reply.
   * Cannot be combined with `GROUPBY`.
   *
   * @since Redis 8.10
   */
  EXCLUDEEMPTY?: boolean;
}

export function parseRangeMultiArguments(
  parser: CommandParser,
  fromTimestamp: Timestamp,
  toTimestamp: Timestamp,
  options: TsRangeMultiAggrOptions
) {
  parseRangeCommonArguments(parser, fromTimestamp, toTimestamp, options);

  if (options.ALIGN !== undefined) {
    parser.push('ALIGN', transformTimestampArgument(options.ALIGN));
  }

  parser.push(
    'AGGREGATION',
    options.AGGREGATION.types.join(','),
    transformTimestampArgument(options.AGGREGATION.timeBucket)
  );

  if (options.AGGREGATION.BUCKETTIMESTAMP) {
    parser.push(
      'BUCKETTIMESTAMP',
      options.AGGREGATION.BUCKETTIMESTAMP
    );
  }

  if (options.AGGREGATION.EMPTY) {
    parser.push('EMPTY');
  }
}

export function transformRangeMultiArguments(
  parser: CommandParser,
  key: RedisArgument,
  fromTimestamp: Timestamp,
  toTimestamp: Timestamp,
  options: TsRangeMultiAggrOptions
) {
  parser.pushKey(key);
  parseRangeMultiArguments(parser, fromTimestamp, toTimestamp, options);
}

export default {
  parseCommand(...args: Parameters<typeof transformRangeMultiArguments>) {
    const parser = args[0];

    parser.push('TS.RANGE');
    transformRangeMultiArguments(...args);
  },
  transformReply: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches TransformReply contract
    2(reply: Resp2Reply<MultiAggregationSamplesRawReply>, preserve?: any, typeMapping?: TypeMapping) {
      return transformMultiAggregationSamplesReply[2](reply, preserve, typeMapping);
    },
    3(reply: MultiAggregationSamplesRawReply) {
      return transformMultiAggregationSamplesReply[3](reply);
    }
  }
} as const satisfies Command;
