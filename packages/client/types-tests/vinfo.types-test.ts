/**
 * Compile-time regression: the VINFO reply is a map (a flat
 * [field, value, ...] array on RESP2), so it must honor the MAP type mapping
 * like HGETALL does. The RESP2 transformer used to hand-build a plain object
 * and ignore the type mapping, so `withTypeMapping({ [RESP_TYPES.MAP]: Map })`
 * users got a plain object on RESP2 and a Map on RESP3.
 *
 * Lives outside `lib/` so it is not picked up by the production build /
 * typedoc. Checked with `npm run test:types -w @redis/client`.
 */
import { RedisClientType, RESP_TYPES } from '../index';

type Client = RedisClientType;
type MappedClient = RedisClientType<{}, {}, {}, 2, { [RESP_TYPES.MAP]: MapConstructor }>;

type VInfoReply = Awaited<ReturnType<Client['vInfo']>>;
type MappedVInfoReply = Awaited<ReturnType<MappedClient['vInfo']>>;

declare const vInfo: VInfoReply;
declare const mappedVInfo: MappedVInfoReply;

// Default mapping: a plain object of metadata field name to value (or null for a missing key).
const vectorDim: number | undefined = vInfo === null ? undefined : vInfo['vector-dim'];

// Must not be a Map under the default mapping.
// @ts-expect-error the default reply is a plain object, not a Map
const notAMap: Map<string, unknown> = vInfo;

// With the MAP type mapping: the reply becomes a Map.
const mappedIsAMap: Map<string, unknown> | null = mappedVInfo;

if (process.env.NODE_ENV !== 'production') {
  console.log(vectorDim, notAMap, mappedIsAMap);
}
