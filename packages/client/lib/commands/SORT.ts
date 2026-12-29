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

function hasWildcard(pattern: RedisArgument): boolean {
  return typeof pattern === 'string'
    ? pattern.includes('*')
    : pattern.includes(0x2a);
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
    // Redis skips sorting when the BY pattern has no `*` (including `nosort`).
    // Prefixing a wildcard-free value with a `keyPrefix` that itself contains
    // `*` would turn that order-preserving request into an external-key sort.
    if (hasWildcard(options.BY)) {
      parser.pushPrefixed(options.BY);
    } else {
      parser.push(options.BY);
    }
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
      // Redis treats a GET pattern without `*` as a constant lookup (and
      // `GET #` refers to the element itself). Prefixing such a value with a
      // `keyPrefix` that contains `*` would turn it into a key pattern.
      if (hasWildcard(pattern)) {
        parser.pushPrefixed(pattern);
      } else {
        parser.push(pattern);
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
