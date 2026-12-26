import type { RedisClientType, RESP_TYPES } from '../index';

type SetMapping = { [RESP_TYPES.SET]: SetConstructor };
type Operation = 'sDiff' | 'sInter' | 'sUnion';

// Only RESP3 encodes the result as a set. The default decoder returns arrays.
export async function checkSetOperations(
  command: Operation,
  resp2: RedisClientType<{}, {}, {}, 2, SetMapping>,
  resp3: RedisClientType<{}, {}, {}, 3>,
  mapped: RedisClientType<{}, {}, {}, 3, SetMapping>
): Promise<[string[], string[], Set<string>]> {
  return [
    await resp2[command]('key'),
    await resp3[command]('key'),
    await mapped[command]('key')
  ];
}

export async function checkPopCount(
  resp2: RedisClientType<{}, {}, {}, 2, SetMapping>,
  resp3: RedisClientType<{}, {}, {}, 3>,
  mapped: RedisClientType<{}, {}, {}, 3, SetMapping>
): Promise<[string[], string[], Set<string>]> {
  return [
    await resp2.sPopCount('key', 2),
    await resp3.sPopCount('key', 2),
    await mapped.sPopCount('key', 2)
  ];
}
