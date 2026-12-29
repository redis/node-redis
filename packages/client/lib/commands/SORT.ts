import { CommandParser } from '../client/parser';
import { RedisArgument, ArrayReply, BlobStringReply, Command } from '../RESP/types';

/**
 * Options for the SORT command
 * 
 * @property BY - Pattern for external key to sort by
 * @property LIMIT - Offset and count for results pagination
 * @property GET - Pattern(s) for retrieving external keys
 * @property DIRECTION - Sort direction: ASC (ascending) or DESC (descending)
 * @property ALPHA - Sort lexicographically instead of numerically
 */
export interface SortOptions {
  BY?: RedisArgument;
  LIMIT?: {
    offset: number;
    count: number;
  };
  GET?: RedisArgument | Array<RedisArgument>;
  DIRECTION?: 'ASC' | 'DESC';
  ALPHA?: boolean;
}

/**
 * Parses sort arguments for the SORT command
 * 
 * @param parser - The command parser
 * @param key - The key to sort
 * @param options - Sort options
 */
export function parseSortArguments(
  parser: CommandParser,
  key: RedisArgument,
  options?: SortOptions
) {
  parser.pushKey(key);

  if (options?.BY !== undefined) {
    parser.push('BY');
    parser.pushPrefixed(options.BY);
  }

  if (options?.LIMIT) {
    parser.push(
      'LIMIT',
      options.LIMIT.offset.toString(),
      options.LIMIT.count.toString()
    );
  }

  if (options?.GET !== undefined) {
    const patterns = Array.isArray(options.GET) ? options.GET : [options.GET];
    for (const pattern of patterns) {
      parser.push('GET');
      // `GET #` refers to the element itself, not a key pattern.
      if (pattern === '#' || (Buffer.isBuffer(pattern) && pattern.toString() === '#')) {
        parser.push(pattern);
      } else {
        parser.pushPrefixed(pattern);
      }
    }
  }

  if (options?.DIRECTION) {
    parser.push(options.DIRECTION);
  }

  if (options?.ALPHA) {
    parser.push('ALPHA');
  }
}

export default {
  parseCommand(parser: CommandParser, key: RedisArgument, options?: SortOptions) {
    parser.push('SORT');
    parseSortArguments(parser, key, options);
  },
  transformReply: undefined as unknown as () => ArrayReply<BlobStringReply>
} as const satisfies Command;
