import { strict as assert } from 'node:assert';
import { RESP_TYPES } from '@redis/client';
import GET from './GET';
import RANGE from './RANGE';
import REVRANGE from './REVRANGE';
import READ from './READ';
import RANGE_MULTIAGGR from './RANGE_MULTIAGGR';
import REVRANGE_MULTIAGGR from './REVRANGE_MULTIAGGR';
import MGET from './MGET';
import MGET_WITHLABELS from './MGET_WITHLABELS';
import MGET_SELECTED_LABELS from './MGET_SELECTED_LABELS';
import MRANGE from './MRANGE';
import MREVRANGE from './MREVRANGE';
import MRANGE_WITHLABELS from './MRANGE_WITHLABELS';
import MRANGE_SELECTED_LABELS from './MRANGE_SELECTED_LABELS';
import MRANGE_GROUPBY from './MRANGE_GROUPBY';
import MRANGE_WITHLABELS_GROUPBY from './MRANGE_WITHLABELS_GROUPBY';
import MRANGE_SELECTED_LABELS_GROUPBY from './MRANGE_SELECTED_LABELS_GROUPBY';
import MRANGE_MULTIAGGR from './MRANGE_MULTIAGGR';
import MRANGE_WITHLABELS_MULTIAGGR from './MRANGE_WITHLABELS_MULTIAGGR';
import MRANGE_SELECTED_LABELS_MULTIAGGR from './MRANGE_SELECTED_LABELS_MULTIAGGR';
import NRANGE from './NRANGE';
import NREVRANGE from './NREVRANGE';
import {
  transformSampleReply,
  transformNullableSampleReply,
  transformSamplesReply,
  transformMultiAggregationSampleReply,
  transformMultiAggregationSamplesReply,
  transformPivotSamplesReply
} from './helpers';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- test helper
type Fn = (...args: Array<any>) => any;

const DOUBLE_AS_STRING = { [RESP_TYPES.DOUBLE]: String };
const DOUBLE_AS_STRING_BLOB_AS_BUFFER = {
  [RESP_TYPES.DOUBLE]: String,
  [RESP_TYPES.BLOB_STRING]: Buffer
};

// [raw RESP2 server string, expected number with the default type mapping]
const DEFAULT_CASES: Array<[string, number]> = [
  ['0', 0],
  ['1', 1],
  ['-1', -1],
  ['1.5', 1.5],
  ['-2.25', -2.25],
  ['1e308', 1e308],
  ['-1e308', -1e308],
  ['1.7976931348623157e+308', Number.MAX_VALUE],
  ['5e-324', Number.MIN_VALUE],
  ['1e-7', 1e-7],
  ['12345678901234567890', Number('12345678901234567890')],
  ['inf', Infinity],
  ['+inf', Infinity],
  ['-inf', -Infinity]
];

function sameNumber(actual: unknown, expected: number) {
  assert.equal(typeof actual, 'number');
  assert.ok(Object.is(actual, expected), `expected ${expected}, got ${String(actual)}`);
}

describe('TimeSeries sample reply helpers (RESP2)', () => {
  describe('transformSampleReply', () => {
    it('default type mapping parses numbers', () => {
      for (const [raw, expected] of DEFAULT_CASES) {
        const sample = transformSampleReply[2]([1000, raw] as never);
        assert.equal(sample.timestamp, 1000);
        sameNumber(sample.value, expected);
      }
    });

    it('default type mapping maps nan to NaN', () => {
      assert.ok(Number.isNaN(transformSampleReply[2]([1000, 'nan'] as never).value));
    });

    it('default type mapping parses Buffer values', () => {
      for (const [raw, expected] of DEFAULT_CASES) {
        sameNumber(transformSampleReply[2]([1000, Buffer.from(raw)] as never).value, expected);
      }
      assert.ok(Number.isNaN(transformSampleReply[2]([1000, Buffer.from('nan')] as never).value));
    });

    it('honors the DOUBLE typeMapping (String)', () => {
      for (const [raw] of [...DEFAULT_CASES, ['nan']]) {
        assert.deepEqual(
          transformSampleReply[2]([1000, raw] as never, undefined, DOUBLE_AS_STRING),
          { timestamp: 1000, value: raw }
        );
      }
    });

    it('honors the DOUBLE typeMapping (String) for Buffer values', () => {
      assert.deepEqual(
        transformSampleReply[2](
          [1000, Buffer.from('-inf')] as never,
          undefined,
          DOUBLE_AS_STRING_BLOB_AS_BUFFER
        ),
        { timestamp: 1000, value: '-inf' }
      );
    });

    it('matches RESP3 with the same type mapping', () => {
      for (const [raw, expected] of DEFAULT_CASES) {
        assert.deepEqual(
          transformSampleReply[2]([1000, raw] as never),
          transformSampleReply[3]([1000, expected] as never)
        );
        // RESP3 with DOUBLE: String hands back the raw string from the server
        assert.deepEqual(
          transformSampleReply[2]([1000, raw] as never, undefined, DOUBLE_AS_STRING),
          transformSampleReply[3]([1000, raw] as never)
        );
      }
    });
  });

  describe('transformNullableSampleReply', () => {
    it('returns null for an empty reply', () => {
      assert.equal(transformNullableSampleReply[2]([] as never), null);
      assert.equal(transformNullableSampleReply[2]([] as never, undefined, DOUBLE_AS_STRING), null);
    });

    it('transforms a sample', () => {
      assert.deepEqual(
        transformNullableSampleReply[2]([1000, '1.5'] as never),
        { timestamp: 1000, value: 1.5 }
      );
      assert.deepEqual(
        transformNullableSampleReply[2]([1000, '1.5'] as never, undefined, DOUBLE_AS_STRING),
        { timestamp: 1000, value: '1.5' }
      );
    });
  });

  describe('transformSamplesReply', () => {
    it('returns an empty array for an empty reply', () => {
      assert.deepEqual(transformSamplesReply[2]([] as never), []);
      assert.deepEqual(transformSamplesReply[2]([] as never, undefined, DOUBLE_AS_STRING), []);
    });

    it('default and DOUBLE: String', () => {
      const raw = [[1, '1.5'], [2, '-inf'], [3, 'inf']] as never;
      assert.deepEqual(transformSamplesReply[2](raw), [
        { timestamp: 1, value: 1.5 },
        { timestamp: 2, value: -Infinity },
        { timestamp: 3, value: Infinity }
      ]);
      assert.deepEqual(transformSamplesReply[2](raw, undefined, DOUBLE_AS_STRING), [
        { timestamp: 1, value: '1.5' },
        { timestamp: 2, value: '-inf' },
        { timestamp: 3, value: 'inf' }
      ]);
    });
  });

  describe('transformMultiAggregationSample(s)Reply', () => {
    it('default and DOUBLE: String', () => {
      const raw = [1, '1.5', '-inf', '1e308'] as never;
      assert.deepEqual(transformMultiAggregationSampleReply[2](raw), {
        timestamp: 1,
        values: [1.5, -Infinity, 1e308]
      });
      assert.deepEqual(transformMultiAggregationSampleReply[2](raw, undefined, DOUBLE_AS_STRING), {
        timestamp: 1,
        values: ['1.5', '-inf', '1e308']
      });
    });

    it('Buffer values', () => {
      const raw = [1, Buffer.from('2'), Buffer.from('inf')] as never;
      assert.deepEqual(transformMultiAggregationSampleReply[2](raw), {
        timestamp: 1,
        values: [2, Infinity]
      });
      assert.deepEqual(
        transformMultiAggregationSampleReply[2](raw, undefined, DOUBLE_AS_STRING_BLOB_AS_BUFFER),
        { timestamp: 1, values: ['2', 'inf'] }
      );
    });

    it('samples: empty, default and DOUBLE: String', () => {
      assert.deepEqual(transformMultiAggregationSamplesReply[2]([] as never), []);
      const raw = [[1, '1', '2'], [2, '3', '4']] as never;
      assert.deepEqual(transformMultiAggregationSamplesReply[2](raw), [
        { timestamp: 1, values: [1, 2] },
        { timestamp: 2, values: [3, 4] }
      ]);
      assert.deepEqual(transformMultiAggregationSamplesReply[2](raw, undefined, DOUBLE_AS_STRING), [
        { timestamp: 1, values: ['1', '2'] },
        { timestamp: 2, values: ['3', '4'] }
      ]);
    });
  });

  describe('transformPivotSamplesReply', () => {
    it('empty reply', () => {
      assert.deepEqual(transformPivotSamplesReply[2]([] as never), []);
    });

    it('default maps nan/inf', () => {
      const [row] = transformPivotSamplesReply[2]([[1, ['1.5', 'nan', '-inf', 'inf']]] as never);
      assert.equal(row.timestamp, 1);
      assert.equal(row.values.length, 4);
      assert.equal(row.values[0], 1.5);
      assert.ok(Number.isNaN(row.values[1] as unknown as number));
      assert.equal(row.values[2], -Infinity);
      assert.equal(row.values[3], Infinity);
    });

    it('honors the DOUBLE typeMapping (String)', () => {
      assert.deepEqual(
        transformPivotSamplesReply[2](
          [[1, ['1.5', 'nan', '-inf']], [2, [Buffer.from('3'), '4', '5']]] as never,
          undefined,
          DOUBLE_AS_STRING_BLOB_AS_BUFFER
        ),
        [
          { timestamp: 1, values: ['1.5', 'nan', '-inf'] },
          { timestamp: 2, values: ['3', '4', '5'] }
        ]
      );
    });

    it('matches RESP3 with the same type mapping', () => {
      assert.deepEqual(
        transformPivotSamplesReply[2]([[1, ['1.5', '-inf']]] as never),
        transformPivotSamplesReply[3]([[1, [1.5, -Infinity]]] as never)
      );
      assert.deepEqual(
        transformPivotSamplesReply[2]([[1, ['1.5', '-inf']]] as never, undefined, DOUBLE_AS_STRING),
        transformPivotSamplesReply[3]([[1, ['1.5', '-inf']]] as never)
      );
    });
  });
});

describe('TimeSeries RESP2 command replies honor the DOUBLE typeMapping', () => {
  // Every command whose RESP2 reply carries sample values. Each entry builds a raw
  // RESP2 reply from a list of value strings and extracts the transformed values.
  const sample = (v: unknown) => [1000, v];
  const labels = [['label', 'value']];
  const groupLabels = [['label', 'value'], ['__reducer__', 'sum'], ['__source__', 'k']];
  const flat = (samples: Array<{ value: unknown }>) => samples.map(s => s.value);
  const flatMulti = (samples: Array<{ values: Array<unknown> }>) => samples.flatMap(s => s.values);
  const mapValues = (reply: unknown, pick: (v: never) => Array<unknown>) =>
    Object.values(reply as Record<string, never>).flatMap(pick);

  const COMMANDS: Array<{
    name: string;
    transform: Fn;
    build: (values: Array<unknown>) => unknown;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test helper
    extract: (reply: any) => Array<unknown>;
  }> = [
    { name: 'TS.GET', transform: GET.transformReply[2], build: ([v]) => sample(v), extract: r => [(r as { value: unknown }).value] },
    { name: 'TS.RANGE', transform: RANGE.transformReply[2], build: vs => vs.map(sample), extract: flat as never },
    { name: 'TS.REVRANGE', transform: REVRANGE.transformReply[2], build: vs => vs.map(sample), extract: flat as never },
    { name: 'TS.READ', transform: READ.transformReply[2], build: vs => vs.map(sample), extract: flat as never },
    { name: 'TS.RANGE (multi-aggregation)', transform: RANGE_MULTIAGGR.transformReply[2], build: vs => [[1000, ...vs]], extract: flatMulti as never },
    { name: 'TS.REVRANGE (multi-aggregation)', transform: REVRANGE_MULTIAGGR.transformReply[2], build: vs => [[1000, ...vs]], extract: flatMulti as never },
    { name: 'TS.MGET', transform: MGET.transformReply[2], build: ([v]) => [['k', [], sample(v)]], extract: r => mapValues(r, (e: { sample: { value: unknown } }) => [e.sample.value] as never) },
    { name: 'TS.MGET WITHLABELS', transform: MGET_WITHLABELS.transformReply[2], build: ([v]) => [['k', labels, sample(v)]], extract: r => mapValues(r, (e: { sample: { value: unknown } }) => [e.sample.value] as never) },
    { name: 'TS.MGET SELECTED_LABELS', transform: MGET_SELECTED_LABELS.transformReply[2], build: ([v]) => [['k', labels, sample(v)]], extract: r => mapValues(r, (e: { sample: { value: unknown } }) => [e.sample.value] as never) },
    { name: 'TS.MRANGE', transform: MRANGE.transformReply[2], build: vs => [['k', [], vs.map(sample)]], extract: r => mapValues(r, flat as never) },
    { name: 'TS.MREVRANGE', transform: MREVRANGE.transformReply[2], build: vs => [['k', [], vs.map(sample)]], extract: r => mapValues(r, flat as never) },
    { name: 'TS.MRANGE WITHLABELS', transform: MRANGE_WITHLABELS.transformReply[2], build: vs => [['k', labels, vs.map(sample)]], extract: r => mapValues(r, ((e: { samples: Array<{ value: unknown }> }) => flat(e.samples)) as never) },
    { name: 'TS.MRANGE SELECTED_LABELS', transform: MRANGE_SELECTED_LABELS.transformReply[2], build: vs => [['k', labels, vs.map(sample)]], extract: r => mapValues(r, ((e: { samples: Array<{ value: unknown }> }) => flat(e.samples)) as never) },
    { name: 'TS.MRANGE GROUPBY', transform: MRANGE_GROUPBY.transformReply[2], build: vs => [['k', [], vs.map(sample)]], extract: r => mapValues(r, ((e: { samples: Array<{ value: unknown }> }) => flat(e.samples)) as never) },
    { name: 'TS.MRANGE WITHLABELS GROUPBY', transform: MRANGE_WITHLABELS_GROUPBY.transformReply[2], build: vs => [['k', groupLabels, vs.map(sample)]], extract: r => mapValues(r, ((e: { samples: Array<{ value: unknown }> }) => flat(e.samples)) as never) },
    { name: 'TS.MRANGE SELECTED_LABELS GROUPBY', transform: MRANGE_SELECTED_LABELS_GROUPBY.transformReply[2], build: vs => [['k', labels, vs.map(sample)]], extract: r => mapValues(r, ((e: { samples: Array<{ value: unknown }> }) => flat(e.samples)) as never) },
    { name: 'TS.MRANGE (multi-aggregation)', transform: MRANGE_MULTIAGGR.transformReply[2], build: vs => [['k', [], [[1000, ...vs]]]], extract: r => mapValues(r, flatMulti as never) },
    { name: 'TS.MRANGE WITHLABELS (multi-aggregation)', transform: MRANGE_WITHLABELS_MULTIAGGR.transformReply[2], build: vs => [['k', labels, [[1000, ...vs]]]], extract: r => mapValues(r, ((e: { samples: Array<{ values: Array<unknown> }> }) => flatMulti(e.samples)) as never) },
    { name: 'TS.MRANGE SELECTED_LABELS (multi-aggregation)', transform: MRANGE_SELECTED_LABELS_MULTIAGGR.transformReply[2], build: vs => [['k', labels, [[1000, ...vs]]]], extract: r => mapValues(r, ((e: { samples: Array<{ values: Array<unknown> }> }) => flatMulti(e.samples)) as never) },
    { name: 'TS.NRANGE', transform: NRANGE.transformReply[2], build: vs => [[1000, vs]], extract: flatMulti as never },
    { name: 'TS.NREVRANGE', transform: NREVRANGE.transformReply[2], build: vs => [[1000, vs]], extract: flatMulti as never }
  ];

  for (const { name, transform, build, extract } of COMMANDS) {
    describe(name, () => {
      const raw = (...vs: Array<unknown>) => build(vs);

      it('default type mapping', () => {
        const values = extract(transform(raw('1.5', '-inf', 'inf')));
        sameNumber(values[0], 1.5);
        if (values.length > 1) {
          sameNumber(values[1], -Infinity);
          sameNumber(values[2], Infinity);
        }
      });

      it('default type mapping, Buffer values', () => {
        const values = extract(transform(raw(Buffer.from('-2.5'))));
        sameNumber(values[0], -2.5);
      });

      it('DOUBLE: String', () => {
        const values = extract(transform(raw('1.5', '-inf', 'inf'), undefined, DOUBLE_AS_STRING));
        assert.deepEqual(values, ['1.5', '-inf', 'inf'].slice(0, values.length));
      });

      it('DOUBLE: String, Buffer values', () => {
        const values = extract(
          transform(raw(Buffer.from('2.5')), undefined, DOUBLE_AS_STRING_BLOB_AS_BUFFER)
        );
        assert.deepEqual(values, ['2.5']);
      });
    });
  }

  describe('TS.GET', () => {
    it('empty reply is null', () => {
      assert.equal(GET.transformReply[2]([] as never), null);
      assert.equal(GET.transformReply[2]([] as never, undefined, DOUBLE_AS_STRING), null);
    });

    it('inf, -inf and nan', () => {
      sameNumber(GET.transformReply[2]([1, 'inf'] as never)!.value, Infinity);
      sameNumber(GET.transformReply[2]([1, '+inf'] as never)!.value, Infinity);
      sameNumber(GET.transformReply[2]([1, '-inf'] as never)!.value, -Infinity);
      assert.ok(Number.isNaN(GET.transformReply[2]([1, 'nan'] as never)!.value));
    });

    it('matches RESP3 with DOUBLE: String', () => {
      assert.deepEqual(
        GET.transformReply[2]([1, '1.5'] as never, undefined, DOUBLE_AS_STRING),
        GET.transformReply[3]([1, '1.5'] as never)
      );
    });
  });

  describe('TS.MGET', () => {
    it('null sample (empty series) is unchanged', () => {
      assert.deepEqual(
        MGET.transformReply[2]([['k', [], []]] as never, undefined, DOUBLE_AS_STRING),
        { k: { sample: null } }
      );
      assert.deepEqual(
        MGET.transformReply[2]([['k', [], []]] as never, undefined),
        { k: { sample: null } }
      );
    });

    it('works together with the MAP typeMapping', () => {
      assert.deepEqual(
        MGET.transformReply[2](
          [['k', [], [1, '1.5']]] as never,
          undefined,
          { [RESP_TYPES.MAP]: Map, [RESP_TYPES.DOUBLE]: String }
        ),
        new Map([['k', { sample: { timestamp: 1, value: '1.5' } }]])
      );
    });
  });
});
