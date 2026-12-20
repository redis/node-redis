import { CommandParser } from '../client/parser';
import { RESP_TYPES } from '../RESP/decoder';
import { ArrayReply, TuplesToMapReply, BlobStringReply, NumberReply, Command, TypeMapping } from '../RESP/types';

export type ModuleListReply = ArrayReply<TuplesToMapReply<[
  [BlobStringReply<'name'>, BlobStringReply],
  [BlobStringReply<'ver'>, NumberReply],
]>>;

function moduleEntries(moduleReply: unknown): Array<[string, unknown]> {
  if (Array.isArray(moduleReply)) {
    const entries: Array<[string, unknown]> = [];
    for (let i = 0; i + 1 < moduleReply.length; i += 2) {
      const key = moduleReply[i];
      if (key === null || key === undefined) continue;
      entries.push([(key as { toString(): string }).toString(), moduleReply[i + 1]]);
    }
    return entries;
  }

  if (moduleReply instanceof Map) {
    return Array.from(moduleReply.entries(), ([key, value]) => {
      const k = key === null || key === undefined
        ? ''
        : (key as { toString(): string }).toString();
      return [k, value];
    });
  }

  if (moduleReply !== null && typeof moduleReply === 'object') {
    return Object.entries(moduleReply as Record<string, unknown>);
  }

  return [];
}

function transformModuleReply(moduleReply: unknown) {
  const result: Record<string, unknown> = {};
  for (const [key, value] of moduleEntries(moduleReply)) {
    result[key] = value;
  }
  return result as { name: BlobStringReply; ver: NumberReply } & Record<string, unknown>;
}

export function transformModuleListReply(reply: Array<unknown>) {
  return reply.map(moduleReply => transformModuleReply(moduleReply));
}

function transformReply(reply: Array<unknown>, _preserve?: unknown, typeMapping?: TypeMapping) {
  const mapType = typeMapping?.[RESP_TYPES.MAP];
  // RESP2 sends flat pairs. The RESP3 decoder already applies the requested mapping.
  if (mapType === Map) {
    return reply.map(entry => entry instanceof Map ? entry : new Map(moduleEntries(entry))) as unknown as ModuleListReply;
  }
  return (mapType === Array ? reply : transformModuleListReply(reply)) as unknown as ModuleListReply;
}

export default {
  IS_READ_ONLY: true,
  parseCommand(parser: CommandParser) {
    parser.push('MODULE', 'LIST');
  },
  transformReply: {
    2: transformReply,
    3: transformReply
  }
} as const satisfies Command;
