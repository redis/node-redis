import { RESP_TYPES, TypeMapping } from "@redis/client";
import { transformBooleanReply } from '@redis/client/dist/lib/commands/generic-transformers';
import { ArrayReply, BooleanReply, NumberReply, SimpleErrorReply, UnwrapReply } from '@redis/client/dist/lib/RESP/types';

/**
 * When a non-scaling filter is full, the reply has an error for the first item that
 * does not fit, and nothing for the items after it.
 */
export const transformAddItemsReply = {
  2: (reply: UnwrapReply<ArrayReply<NumberReply<0 | 1> | SimpleErrorReply>>) =>
    reply.map(item => item instanceof Error ? item as SimpleErrorReply : transformBooleanReply[2](item as NumberReply<0 | 1>)),
  3: undefined as unknown as () => ArrayReply<BooleanReply | SimpleErrorReply>
};

export function transformInfoV2Reply<T>(reply: Array<unknown>, typeMapping?: TypeMapping): T {
  const entries = reply as Array<{ toString(): string }>;
  const mapType = typeMapping ? typeMapping[RESP_TYPES.MAP] : undefined;

  switch (mapType) {
    case Array: {
      return reply as unknown as T;
    }
    case Map: {
      const ret = new Map<string, unknown>();

      for (let i = 0; i < entries.length; i += 2) {
        ret.set(entries[i].toString(), entries[i + 1]);
      }

      return ret as unknown as T;
    }
    default: {
      const ret: Record<string, unknown> = {};

      for (let i = 0; i < entries.length; i += 2) {
        ret[entries[i].toString()] = entries[i + 1];
      }

      return ret as unknown as T;
    }
  }
}
