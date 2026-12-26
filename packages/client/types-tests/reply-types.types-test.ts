/**
 * Compile-time regression for replies that were declared with the wrong type:
 *
 * - RANDOMKEY replies with a key name, or null when the database is empty, but
 *   was declared as a number.
 * - HSTRLEN replies with the length of the value, but was declared as an array
 *   of strings.
 * - MSETNX replies with 1 when all the keys were set and 0 when none were, but
 *   was declared as 'OK', so `reply === 'OK'` compiled while never matching.
 * - GEOHASH replies with null for every member that does not exist, but the
 *   elements were declared as strings only.
 *
 * Lives outside lib/ so it is not picked up by the production build / typedoc.
 * Checked with `npm run test:types -w @redis/client`.
 */
import { createClient, RESP_TYPES } from '../index';

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends
  (<T>() => T extends B ? 1 : 2) ? true : false;

type Assert<T extends true> = T;

type Client = ReturnType<typeof createClient<{}, {}, {}, 3, {}>>;
type Resp2Client = ReturnType<typeof createClient<{}, {}, {}, 2, {}>>;
type BufferClient = ReturnType<typeof createClient<{}, {}, {}, 3, {
  [RESP_TYPES.BLOB_STRING]: typeof Buffer;
}>>;

type Reply<C extends Client | Resp2Client | BufferClient, M extends keyof C> =
  C[M] extends (...args: never) => Promise<infer R> ? R : never;

export type Assertions = [
  Assert<Equal<Reply<Client, 'randomKey'>, string | null>>,
  Assert<Equal<Reply<Resp2Client, 'randomKey'>, string | null>>,
  Assert<Equal<Reply<BufferClient, 'randomKey'>, Buffer | null>>,

  Assert<Equal<Reply<Client, 'hStrLen'>, number>>,
  Assert<Equal<Reply<Resp2Client, 'hStrLen'>, number>>,

  Assert<Equal<Reply<Client, 'mSetNX'>, 0 | 1>>,
  Assert<Equal<Reply<Resp2Client, 'mSetNX'>, 0 | 1>>,

  Assert<Equal<Reply<Client, 'geoHash'>, Array<string | null>>>,
  Assert<Equal<Reply<Resp2Client, 'geoHash'>, Array<string | null>>>,
  Assert<Equal<Reply<BufferClient, 'geoHash'>, Array<Buffer | null>>>
];
