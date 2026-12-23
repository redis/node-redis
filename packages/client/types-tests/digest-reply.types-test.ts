import type { CommandReply, ReplyWithTypeMapping } from '../lib/RESP/types';
import type DIGEST from '../lib/commands/DIGEST';
import { RESP_TYPES } from '../lib/RESP/decoder';

type Assert<T extends true> = T;
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type DigestReply<R extends 2 | 3> = ReplyWithTypeMapping<CommandReply<typeof DIGEST, R>, {}>;
type BufferReply<R extends 2 | 3> = ReplyWithTypeMapping<CommandReply<typeof DIGEST, R>, { [RESP_TYPES.BLOB_STRING]: typeof Buffer }>;
export type Resp2Digest = Assert<Equal<DigestReply<2>, string | null>>;
export type Resp3Digest = Assert<Equal<DigestReply<3>, string | null>>;
export type Resp2BufferDigest = Assert<Equal<BufferReply<2>, Buffer | null>>;
export type Resp3BufferDigest = Assert<Equal<BufferReply<3>, Buffer | null>>;
