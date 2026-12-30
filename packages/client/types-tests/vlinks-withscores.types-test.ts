/**
 * Compile-time regression: every layer of a VLINKS WITHSCORES reply is a map (a
 * flat [element, score, ...] array on RESP2), so it must honor the MAP type
 * mapping on RESP2 like it does on RESP3.
 *
 * Lives outside `lib/` so it is not picked up by the production build /
 * typedoc. Checked with `npm run test:types -w @redis/client`.
 */
import { RedisClientType, RESP_TYPES } from '../index';

type Client = RedisClientType<{}, {}, {}, 2>;
type MappedClient = RedisClientType<{}, {}, {}, 2, { [RESP_TYPES.MAP]: MapConstructor }>;

declare const layers: Awaited<ReturnType<Client['vLinksWithScores']>>;
declare const mappedLayers: Awaited<ReturnType<MappedClient['vLinksWithScores']>>;

// Default mapping: a plain object of element name to score per layer (or null for a missing key).
const score: number | undefined = layers?.[0]['element'];

// With the MAP type mapping: a Map per layer.
const mappedLayer: Map<string, number> | undefined = mappedLayers?.[0];

if (process.env.NODE_ENV !== 'production') {
  console.log(score, mappedLayer);
}
