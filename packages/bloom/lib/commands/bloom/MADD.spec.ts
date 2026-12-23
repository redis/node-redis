import { strict as assert } from 'node:assert';
import testUtils, { GLOBAL } from '../../test-utils';
import MADD from './MADD';
import { SimpleError } from '@redis/client/lib/errors';
import { parseArgs } from '@redis/client/lib/commands/generic-transformers';

describe('BF.MADD', () => {
  it('transformArguments', () => {
    assert.deepEqual(
      parseArgs(MADD, 'key', ['1', '2']),
      ['BF.MADD', 'key', '1', '2']
    );
  });

  testUtils.testWithClient('client.ts.mAdd', async client => {
    assert.deepEqual(
      await client.bf.mAdd('key', ['1', '2']),
      [true, true]
    );
  }, GLOBAL.SERVERS.OPEN);

  for (const RESP of [2, 3] as const) {
    testUtils.testWithClient(`client.bf.mAdd with a full non-scaling filter, RESP ${RESP}`, async client => {
      await client.bf.reserve('key', 0.01, 2, { NONSCALING: true });

      const reply = await client.bf.mAdd('key', ['1', '2', '3', '4']);

      assert.deepEqual(reply.slice(0, 2), [true, true]);
      assert.equal(reply.length, 3);
      assert.ok(reply[2] instanceof SimpleError);
    }, {
      ...GLOBAL.SERVERS.OPEN,
      clientOptions: {
        ...GLOBAL.SERVERS.OPEN.clientOptions,
        RESP
      }
    });
  }
});
