import { strict as assert } from 'node:assert';
import testUtils, { GLOBAL } from '../test-utils';
import MRANGE_WITHLABELS from './MRANGE_WITHLABELS';
import { TIME_SERIES_AGGREGATION_TYPE } from './CREATERULE';
import { parseArgs } from '@redis/client/lib/commands/generic-transformers';
import { RESP_TYPES } from '@redis/client';

describe('TS.MRANGE_WITHLABELS', () => {
  it('transformArguments', () => {
    assert.deepEqual(
      parseArgs(MRANGE_WITHLABELS, '-', '+', 'label=value', {
        LATEST: true,
        FILTER_BY_TS: [0],
        FILTER_BY_VALUE: {
          min: 0,
          max: 1
        },
        COUNT: 1,
        ALIGN: '-',
        AGGREGATION: {
          type: TIME_SERIES_AGGREGATION_TYPE.AVG,
          timeBucket: 1
        }
      }),
      [
        'TS.MRANGE', '-', '+',
        'LATEST',
        'FILTER_BY_TS', '0',
        'FILTER_BY_VALUE', '0', '1',
        'COUNT', '1',
        'ALIGN', '-',
        'AGGREGATION', 'AVG', '1',
        'WITHLABELS',
        'FILTER', 'label=value'
      ]
    );
  });

  it('transformArguments with EXCLUDEEMPTY', () => {
    assert.deepEqual(
      parseArgs(MRANGE_WITHLABELS, '-', '+', 'label=value', {
        EXCLUDEEMPTY: true
      }),
      [
        'TS.MRANGE', '-', '+',
        'EXCLUDEEMPTY',
        'WITHLABELS',
        'FILTER', 'label=value'
      ]
    );
  });

  it('transformReply maps labels with the MAP type mapping', () => {
    const reply = MRANGE_WITHLABELS.transformReply[2](
      [['key', [['label', 'value']], [[0, '1']]]] as never,
      undefined,
      { [RESP_TYPES.MAP]: Map }
    ) as unknown as Map<string, { labels: unknown }>;

    assert.deepEqual(
      reply.get('key')?.labels,
      new Map([['label', 'value']])
    );
  });

  it('transformReply flattens labels with the ARRAY type mapping', () => {
    const reply = MRANGE_WITHLABELS.transformReply[2](
      [['key', [['label', 'value']], [[0, '1']]]] as never,
      undefined,
      { [RESP_TYPES.MAP]: Array }
    ) as unknown as Array<[string, { labels: unknown }]>;

    assert.deepEqual(
      reply[1].labels,
      ['label', 'value']
    );
  });

  testUtils.testWithClient('client.ts.mRangeWithLabels', async client => {
    const [, reply] = await Promise.all([
      client.ts.add('key', 0, 0, {
        LABELS: { label: 'value' }
      }),
      client.ts.mRangeWithLabels('-', '+', 'label=value')
    ]);

    assert.deepStrictEqual(
      reply,
      Object.defineProperties({}, {
        key: {
          configurable: true,
          enumerable: true,
          value: {
            labels: Object.defineProperties({}, {
              label: {
                configurable: true,
                enumerable: true,
                value: 'value'
              }
            }),
            samples: [{
              timestamp: 0,
              value: 0
            }]
          }
        }
      })
    );
  }, GLOBAL.SERVERS.OPEN);

  testUtils.testWithClient('client.ts.mRangeWithLabels with data', async client => {
    const [, reply] = await Promise.all([
      client.ts.add('key', 0, 0, {
        LABELS: { label: 'value' }
      }),
      client.ts.mRangeWithLabels('-', '+', 'label=value')
    ]);

    // RESP3 returns Map instead of Array at top level and for labels
    assert.ok(typeof reply === 'object' && !Array.isArray(reply));
    assert.ok('key' in reply);

    const entry = reply['key'];
    // Labels should be a Map/object, not an array of tuples
    assert.ok(typeof entry.labels === 'object' && !Array.isArray(entry.labels));
    assert.equal(entry.labels['label'], 'value');

    // Sample values should be numbers (Double in RESP3) not strings
    assert.equal(entry.samples.length, 1);
    assert.equal(typeof entry.samples[0].value, 'number');
    assert.equal(entry.samples[0].value, 0);
    assert.equal(entry.samples[0].timestamp, 0);
  }, GLOBAL.SERVERS.OPEN);
});
