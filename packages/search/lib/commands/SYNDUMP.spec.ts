import { strict as assert } from 'node:assert';
import testUtils, { GLOBAL } from '../test-utils';
import SYNDUMP from './SYNDUMP';
import { SCHEMA_FIELD_TYPE } from './CREATE';
import { parseArgs } from '@redis/client/lib/commands/generic-transformers';
import { RESP_TYPES } from '@redis/client';

describe('FT.SYNDUMP', () => {
  it('transformArguments', () => {
    assert.deepEqual(
      parseArgs(SYNDUMP, 'index'),
      ['FT.SYNDUMP', 'index']
    );
  });

  describe('transformReply', () => {
    const rawReply = [
      Buffer.from('hello'), [Buffer.from('group1')],
      Buffer.from('hi'), [Buffer.from('group1')]
    ] as unknown as Parameters<typeof SYNDUMP.transformReply[2]>[0];

    it('returns a plain object by default', () => {
      assert.deepEqual(
        SYNDUMP.transformReply[2](rawReply),
        {
          hello: [Buffer.from('group1')],
          hi: [Buffer.from('group1')]
        }
      );
    });

    it('honors the MAP typeMapping (Map)', () => {
      const reply = SYNDUMP.transformReply[2](rawReply, undefined, {
        [RESP_TYPES.MAP]: Map
      });

      assert.ok(reply instanceof Map);
      assert.deepEqual(
        [...(reply as unknown as Map<string, unknown>).entries()],
        [['hello', [Buffer.from('group1')]], ['hi', [Buffer.from('group1')]]]
      );
    });

    it('honors the MAP typeMapping (Array)', () => {
      assert.deepEqual(
        SYNDUMP.transformReply[2](rawReply, undefined, {
          [RESP_TYPES.MAP]: Array
        }),
        rawReply
      );
    });
  });

  testUtils.testWithClient('client.ft.synDump', async client => {
    const [, reply] = await Promise.all([
      client.ft.create('index', {
        field: SCHEMA_FIELD_TYPE.TEXT
      }),
      client.ft.synDump('index')
    ]);

    assert.deepEqual(reply, {});
  }, GLOBAL.SERVERS.OPEN);

  testUtils.testWithClient('client.ft.synDump with data', async client => {
    await client.ft.create('index', {
      field: SCHEMA_FIELD_TYPE.TEXT
    });

    await client.ft.synUpdate('index', 'group1', ['hello', 'hi']);

    const reply = await client.ft.synDump('index');

    // RESP2 returns a flat array that transformReply converts to an object
    // Each key should map to an array of synonym group IDs (as Buffer[])
    assert.ok(reply !== null && typeof reply === 'object');
    assert.ok('hello' in reply);
    assert.ok('hi' in reply);
    assert.ok(Array.isArray(reply.hello));
    assert.ok(Array.isArray(reply.hi));
    assert.ok(reply.hello.length > 0);
    assert.ok(reply.hi.length > 0);
  }, GLOBAL.SERVERS.OPEN);

  for (const RESP of [2, 3] as const) {
    testUtils.testWithClient(`client.ft.synDump with Map typeMapping (RESP${RESP})`, async client => {
      await client.ft.create('index', {
        field: SCHEMA_FIELD_TYPE.TEXT
      });

      await client.ft.synUpdate('index', 'group1', ['hello', 'hi']);

      const reply = await client
        .withTypeMapping({ [RESP_TYPES.MAP]: Map })
        .ft.synDump('index');

      assert.ok(reply instanceof Map);
      assert.ok(reply.has('hello'));
      assert.ok(reply.has('hi'));
    }, {
      ...GLOBAL.SERVERS.OPEN,
      clientOptions: {
        ...GLOBAL.SERVERS.OPEN.clientOptions,
        RESP
      }
    });
  }
});
