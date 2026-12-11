import { strict as assert } from 'node:assert';
import testUtils, { GLOBAL } from '../test-utils';
import PROFILE_SEARCH from './PROFILE_SEARCH';
import { SCHEMA_FIELD_TYPE } from './CREATE';
import { parseArgs } from '@redis/client/lib/commands/generic-transformers';
import { DEFAULT_DIALECT } from '../dialect/default';

describe('PROFILE SEARCH', () => {
  describe('transformArguments', () => {
    it('without options', () => {
      assert.deepEqual(
        Array.from(parseArgs(PROFILE_SEARCH, 'index', 'query')),
        ['FT.PROFILE', 'index', 'SEARCH', 'QUERY', 'query', 'DIALECT', DEFAULT_DIALECT]
      );
    });

    it('with options', () => {
      assert.deepEqual(
        Array.from(parseArgs(PROFILE_SEARCH, 'index', 'query', {
          LIMITED: true,
          VERBATIM: true,
          INKEYS: 'key'
        })),
        ['FT.PROFILE', 'index', 'SEARCH', 'LIMITED', 'QUERY', 'query',
          'VERBATIM', 'INKEYS', '1', 'key', 'DIALECT', DEFAULT_DIALECT]
      );
    });
  });

  testUtils.testWithClientIfVersionWithinRange([[8], 'LATEST'], 'client.ft.search', async client => {
    await Promise.all([
      client.ft.create('index', {
        field: SCHEMA_FIELD_TYPE.NUMERIC
      }),
      client.hSet('1', 'field', '1')
    ]);

    const normalizeObject = obj => JSON.parse(JSON.stringify(obj));

    const res = await client.ft.profileSearch('index', '*');

    const normalizedRes = normalizeObject(res);
    assert.equal(normalizedRes.results.total, 1);

    assert.ok(normalizedRes.profile[0] === 'Shards');
    assert.ok(Array.isArray(normalizedRes.profile[1]));
    assert.ok(normalizedRes.profile[2] === 'Coordinator');
    assert.ok(Array.isArray(normalizedRes.profile[3]));

    const shardProfile = normalizedRes.profile[1][0];
    assert.ok(shardProfile.includes('Total profile time'));
    assert.ok(shardProfile.includes('Parsing time'));
    assert.ok(shardProfile.includes('Pipeline creation time'));
    assert.ok(shardProfile.includes('Warning'));
    assert.ok(shardProfile.includes('Iterators profile'));
    ;

  }, GLOBAL.SERVERS.OPEN);





  testUtils.testWithClientIfVersionWithinRange([[7, 2, 0], [7, 4, 0]], 'client.ft.search', async client => {
    await Promise.all([
      client.ft.create('index', {
        field: SCHEMA_FIELD_TYPE.NUMERIC
      }),
      client.hSet('1', 'field', '1')
    ]);

    const normalizeObject = obj => JSON.parse(JSON.stringify(obj));

    const res = await client.ft.profileSearch('index', '*');

    const normalizedRes = normalizeObject(res);
    assert.equal(normalizedRes.results.total, 1);

    assert.ok(Array.isArray(normalizedRes.profile));
    assert.equal(normalizedRes.profile[0][0], 'Total profile time');
    assert.equal(normalizedRes.profile[1][0], 'Parsing time');
    assert.equal(normalizedRes.profile[2][0], 'Pipeline creation time');
    assert.equal(normalizedRes.profile[3][0], 'Warning');
    assert.equal(normalizedRes.profile[4][0], 'Iterators profile');
    assert.equal(normalizedRes.profile[5][0], 'Result processors profile');

    const iteratorsProfile = normalizedRes.profile[4][1];
    assert.equal(iteratorsProfile[0], 'Type');
    assert.equal(iteratorsProfile[1], 'WILDCARD');
    assert.equal(iteratorsProfile[2], 'Time');
    assert.equal(iteratorsProfile[4], 'Counter');

  }, GLOBAL.SERVERS.OPEN);

  testUtils.testWithClientIfVersionWithinRange([[8], 'LATEST'], 'client.ft.profileSearch returns structured response', async client => {
    await Promise.all([
      client.ft.create('index', {
        field: SCHEMA_FIELD_TYPE.NUMERIC
      }),
      client.hSet('1', 'field', '1')
    ]);

    const res = await client.ft.profileSearch('index', '*');

    // Transformed reply has { results, profile }
    assert.ok(typeof res === 'object' && res !== null);
    assert.ok(!Array.isArray(res));

    const keys = Object.keys(res as Record<string, unknown>);
    assert.ok(keys.includes('results'), `Expected 'results' key in response, got keys: ${keys}`);
    assert.ok(keys.includes('profile'), `Expected 'profile' key in response, got keys: ${keys}`);
  }, GLOBAL.SERVERS.OPEN);

  testUtils.testWithClientIfVersionWithinRange([[8], 'LATEST'], 'client.ft.profileSearch preserves WITHSCORES layout', async client => {
    await Promise.all([
      client.ft.create('index', { field: SCHEMA_FIELD_TYPE.TEXT }),
      client.hSet('1', 'field', 'hello world')
    ]);

    // profileSearch shares SEARCH's reply transformer; WITHSCORES must parse the
    // score without shifting id/value (regression: preserve was never set here).
    const res = await client.ft.profileSearch('index', 'hello', { WITHSCORES: true });
    const { results } = res as { results: { total: number; documents: Array<{ id: string; score?: number; value: unknown }> } };

    assert.strictEqual(results.total, 1);
    assert.strictEqual(results.documents[0].id, '1');
    assert.strictEqual(typeof results.documents[0].score, 'number');
  }, GLOBAL.SERVERS.OPEN);

  describe('transformReply', () => {
    it('RESP2 normalizes the profile payload like RESP3', () => {
      const legacyProfileResp2 = [
        'Total profile time', '0.001',
        'Parsing time', '0.0001',
        'Pipeline creation time', '0.0002',
        'Warning', [],
        'Iterators profile', [['Type', 'WILDCARD', 'Time', '0.001', 'Counter', 1]],
        'Result processors profile', [['Type', 'Index', 'Time', '0.001', 'Counter', 1]]
      ];

      const reply = PROFILE_SEARCH.transformReply[2]([
        [0],
        legacyProfileResp2
      ] as unknown as Parameters<typeof PROFILE_SEARCH.transformReply[2]>[0]);

      assert.deepEqual(reply, {
        results: { total: 0, documents: [], warnings: [] },
        profile: [
          ['Total profile time', '0.001'],
          ['Parsing time', '0.0001'],
          ['Pipeline creation time', '0.0002'],
          ['Warning', []],
          ['Iterators profile', ['Type', 'WILDCARD', 'Time', '0.001', 'Counter', 1]],
          ['Result processors profile', ['Type', 'Index', 'Time', '0.001', 'Counter', 1]]
        ]
      });
    });

    it('RESP2 profile deep-equals the RESP3 profile for the same data', () => {
      const legacyProfileMap = new Map<string, unknown>([
        ['Total profile time', '0.001'],
        ['Parsing time', '0.0001'],
        ['Pipeline creation time', '0.0002'],
        ['Warning', []],
        ['Iterators profile', [new Map([['Type', 'WILDCARD'], ['Time', '0.001'], ['Counter', 1]])]],
        ['Result processors profile', [new Map([['Type', 'Index'], ['Time', '0.001'], ['Counter', 1]])]]
      ]);

      const resp2 = PROFILE_SEARCH.transformReply[2]([
        [0],
        [
          'Total profile time', '0.001',
          'Parsing time', '0.0001',
          'Pipeline creation time', '0.0002',
          'Warning', [],
          'Iterators profile', [['Type', 'WILDCARD', 'Time', '0.001', 'Counter', 1]],
          'Result processors profile', [['Type', 'Index', 'Time', '0.001', 'Counter', 1]]
        ]
      ] as unknown as Parameters<typeof PROFILE_SEARCH.transformReply[2]>[0]);

      const resp3 = PROFILE_SEARCH.transformReply[3](new Map([
        ['Results', [0]],
        ['Profile', legacyProfileMap]
      ]) as unknown as Parameters<typeof PROFILE_SEARCH.transformReply[3]>[0]);

      assert.deepEqual(resp2, resp3);
    });
  });

});
