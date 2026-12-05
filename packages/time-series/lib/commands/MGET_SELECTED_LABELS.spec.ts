import { strict as assert } from 'node:assert';
import testUtils, { GLOBAL } from '../test-utils';
import MGET_SELECTED_LABELS from './MGET_SELECTED_LABELS';
import { parseArgs } from '@redis/client/lib/commands/generic-transformers';

describe('TS.MGET_SELECTED_LABELS', () => {
  it('transformArguments', () => {
    assert.deepEqual(
      parseArgs(MGET_SELECTED_LABELS, 'label=value', 'label'),
      ['TS.MGET', 'SELECTED_LABELS', 'label', 'FILTER', 'label=value']
    );
  });

  it('throws on an explicitly empty selected labels list', () => {
    assert.throws(() => parseArgs(MGET_SELECTED_LABELS, 'label=value', []));
  });

  testUtils.testWithClient('client.ts.mGetSelectedLabels', async client => {
    const [, reply] = await Promise.all([
      client.ts.add('key', 0, 0, {
        LABELS: { label: 'value' }
      }),
      client.ts.mGetSelectedLabels('label=value', ['label', 'NX'])
    ]);

    assert.deepStrictEqual(reply, Object.defineProperties({}, {
      key: {
        configurable: true,
        enumerable: true,
        value: {
          labels: Object.defineProperties({}, {
            label: {
              configurable: true,
              enumerable: true,
              value: 'value'
            },
            NX: {
              configurable: true,
              enumerable: true,
              value: null
            }
          }),
          sample: {
            timestamp: 0,
            value: 0
          }
        }
      }
    }));
  }, GLOBAL.SERVERS.OPEN);

  for (const RESP of [2, 3] as const) {
    testUtils.testWithClient(`client.ts.mGetSelectedLabels with an empty series (RESP${RESP})`, async client => {
      await client.ts.create('key', { LABELS: { label: 'value' } });

      const reply = await client.ts.mGetSelectedLabels('label=value', 'label');
      assert.equal(reply.key.sample, null);
    }, {
      ...GLOBAL.SERVERS.OPEN,
      clientOptions: {
        ...GLOBAL.SERVERS.OPEN.clientOptions,
        RESP
      }
    });
  }
});
