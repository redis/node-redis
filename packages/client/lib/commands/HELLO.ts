import { CommandParser } from '../client/parser';
import { RedisArgument, RespVersions, TuplesToMapReply, BlobStringReply, NumberReply, ArrayReply, UnwrapReply, Resp2Reply, Command, TypeMapping } from '../RESP/types';
import { RESP_TYPES } from '../RESP/decoder';
import { transformModuleListReply } from './MODULE_LIST';
import { transformTuplesReply } from './generic-transformers';

export interface HelloOptions {
  protover?: RespVersions;
  AUTH?: {
    username: RedisArgument;
    password: RedisArgument;
  };
  SETNAME?: string;
}

export type HelloReply = TuplesToMapReply<[
  [BlobStringReply<'server'>, BlobStringReply],
  [BlobStringReply<'version'>, BlobStringReply],
  [BlobStringReply<'proto'>, NumberReply<RespVersions>],
  [BlobStringReply<'id'>, NumberReply],
  [BlobStringReply<'mode'>, BlobStringReply],
  [BlobStringReply<'role'>, BlobStringReply],
  [BlobStringReply<'modules'>, ArrayReply<TuplesToMapReply<[
    [BlobStringReply<'name'>, BlobStringReply],
    [BlobStringReply<'ver'>, NumberReply]
    /** path and args exist only on Redis 7.0+ */
  ]>>]
]>;

export default {
  parseCommand(parser: CommandParser, protover?: RespVersions, options?: HelloOptions) {
    parser.push('HELLO');

    if (protover) {
      parser.push(protover.toString());

      if (options?.AUTH) {
        parser.push(
          'AUTH',
          options.AUTH.username,
          options.AUTH.password
        );
      }
  
      if (options?.SETNAME !== undefined) {
        parser.push(
          'SETNAME',
          options.SETNAME
        );
      }
    }
  },
  transformReply: {
    2: (
      reply: UnwrapReply<Resp2Reply<HelloReply>>,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches TransformReply contract
      preserve?: any,
      typeMapping?: TypeMapping
    ) => {
      switch (typeMapping?.[RESP_TYPES.MAP]) {
        case Array:
          return reply as unknown as HelloReply;

        case Map: {
          // As RESP3 decodes it: the reply and each module as a Map
          const fields = transformTuplesReply(
            reply as unknown as ArrayReply<BlobStringReply>,
            preserve,
            typeMapping
          ) as unknown as Map<string, unknown>;
          const modules = fields.get('modules');
          if (Array.isArray(modules)) {
            fields.set('modules', modules.map(module => transformTuplesReply(module, preserve, typeMapping)));
          }
          return fields as unknown as HelloReply;
        }
      }

      // Read the fields by name: Sentinel leaves out the role pair, so positions differ.
      const fields = new Map<string, unknown>();
      for (let i = 0; i < reply.length; i += 2) {
        fields.set(String(reply[i]), reply[i + 1]);
      }

      return {
        server: fields.get('server') as BlobStringReply,
        version: fields.get('version') as BlobStringReply,
        proto: fields.get('proto') as NumberReply<RespVersions>,
        id: fields.get('id') as NumberReply,
        mode: fields.get('mode') as BlobStringReply,
        role: fields.get('role') as BlobStringReply,
        // RESP2 sends each module as a flat [key, value, ...] array; map it like MODULE LIST does.
        modules: transformModuleListReply((fields.get('modules') ?? []) as Array<unknown>)
      };
    },
    3: undefined as unknown as () => HelloReply
  }
} as const satisfies Command;
