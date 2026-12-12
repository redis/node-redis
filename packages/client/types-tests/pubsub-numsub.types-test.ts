/**
 * Compile-time regression: PUBSUB NUMSUB and PUBSUB SHARDNUMSUB replies are
 * maps (a flat [channel, count, ...] array on the wire), so they must honor
 * the MAP type mapping like HGETALL does. The declared reply types used to be
 * plain `Record<string, NumberReply>` regardless of the client's typeMapping,
 * so `withTypeMapping({ [RESP_TYPES.MAP]: Map })` users could not access the
 * reply as a Map without casting.
 *
 * Lives outside `lib/` so it is not picked up by the production build /
 * typedoc. Checked with `npm run test:types -w @redis/client`.
 */
import { RedisClientType, RESP_TYPES } from '../index';

type Client = RedisClientType;
type MappedClient = RedisClientType<{}, {}, {}, 2, { [RESP_TYPES.MAP]: MapConstructor }>;

type NumSubReply = Awaited<ReturnType<Client['pubSubNumSub']>>;
type ShardNumSubReply = Awaited<ReturnType<Client['pubSubShardNumSub']>>;
type MappedNumSubReply = Awaited<ReturnType<MappedClient['pubSubNumSub']>>;
type MappedShardNumSubReply = Awaited<ReturnType<MappedClient['pubSubShardNumSub']>>;

declare const numSub: NumSubReply;
declare const shardNumSub: ShardNumSubReply;
declare const mappedNumSub: MappedNumSubReply;
declare const mappedShardNumSub: MappedShardNumSubReply;

// Default mapping: plain records of channel name to count.
const numSubCount: number = numSub['channel'];
const shardNumSubCount: number = shardNumSub['channel'];

// Must not be a Map under the default mapping.
// @ts-expect-error the default reply is a plain object, not a Map
const notAMap: Map<string, number> = numSub;

// With the MAP type mapping: the replies become Maps.
const mappedIsAMap: Map<string, number> = mappedNumSub;
const mappedShardIsAMap: Map<string, number> = mappedShardNumSub;

if (process.env.NODE_ENV !== 'production') {
  console.log(numSubCount, shardNumSubCount, notAMap, mappedIsAMap, mappedShardIsAMap);
}
