import { strict as assert } from 'node:assert';
import testUtils, { GLOBAL } from '../test-utils';
import MEMORY_STATS from './MEMORY_STATS';
import { parseArgs } from './generic-transformers';
import { RESP_TYPES } from '../RESP/decoder';

describe('MEMORY STATS', () => {
  it('transformArguments', () => {
    assert.deepEqual(
      parseArgs(MEMORY_STATS),
      ['MEMORY', 'STATS']
    );
  });

  testUtils.testWithClient('client.memoryStats', async client => {
    const memoryStats = await client.memoryStats();
    assert.equal(typeof memoryStats['peak.allocated'], 'number');
    assert.equal(typeof memoryStats['total.allocated'], 'number');
    assert.equal(typeof memoryStats['startup.allocated'], 'number');
    assert.equal(typeof memoryStats['replication.backlog'], 'number');
    assert.equal(typeof memoryStats['clients.slaves'], 'number');
    assert.equal(typeof memoryStats['clients.normal'], 'number');
    assert.equal(typeof memoryStats['aof.buffer'], 'number');
    assert.equal(typeof memoryStats['lua.caches'], 'number');
    assert.equal(typeof memoryStats['overhead.total'], 'number');
    assert.equal(typeof memoryStats['keys.count'], 'number');
    assert.equal(typeof memoryStats['keys.bytes-per-key'], 'number');
    assert.equal(typeof memoryStats['dataset.bytes'], 'number');
    assert.equal(typeof memoryStats['dataset.percentage'], 'number');
    assert.equal(typeof memoryStats['peak.percentage'], 'number');
    assert.equal(typeof memoryStats['allocator.allocated'], 'number');
    assert.equal(typeof memoryStats['allocator.active'], 'number');
    assert.equal(typeof memoryStats['allocator.resident'], 'number');
    assert.equal(typeof memoryStats['allocator-fragmentation.ratio'], 'number', 'allocator-fragmentation.ratio');
    assert.equal(typeof memoryStats['allocator-fragmentation.bytes'], 'number');
    assert.equal(typeof memoryStats['allocator-rss.ratio'], 'number', 'allocator-rss.ratio');
    assert.equal(typeof memoryStats['allocator-rss.bytes'], 'number');
    assert.equal(typeof memoryStats['rss-overhead.ratio'], 'number', 'rss-overhead.ratio');
    assert.equal(typeof memoryStats['rss-overhead.bytes'], 'number');
    assert.equal(typeof memoryStats['fragmentation'], 'number', 'fragmentation');
    assert.equal(typeof memoryStats['fragmentation.bytes'], 'number');

    if (testUtils.isVersionGreaterThan([7])) {
      assert.equal(typeof memoryStats['cluster.links'], 'number');
      assert.equal(typeof memoryStats['functions.caches'], 'number');
    }
  }, GLOBAL.SERVERS.OPEN);

  it('transformReply RESP2 maps each db.N entry like RESP3', () => {
    const reply = MEMORY_STATS.transformReply[2]([
      'keys.count', 1,
      'db.0', ['overhead.hashtable.main', 392, 'overhead.hashtable.expires', 232],
      'dataset.percentage', '12.5'
    ] as unknown as Parameters<typeof MEMORY_STATS.transformReply[2]>[0]);

    assert.deepEqual(reply, {
      'keys.count': 1,
      'db.0': {
        'overhead.hashtable.main': 392,
        'overhead.hashtable.expires': 232
      },
      'dataset.percentage': 12.5
    });
  });

  describe('transformReply', () => {
    const rawReply = [
      'peak.allocated', 1066416,
      'total.allocated', 1027064,
      'db.0', ['overhead.hashtable.main', 72, 'overhead.hashtable.expires', 0],
      'overhead.total', 968712,
      'keys.count', 1,
      'dataset.percentage', '72.0899963378906',
      'peak.percentage', '96.3099975585938',
      'allocator-fragmentation.ratio', '1.27',
      'allocator-rss.ratio', '2.64',
      'rss-overhead.ratio', '1.1',
      'fragmentation', '4.34',
      'fragmentation.bytes', 3363816
    ] as unknown as Parameters<typeof MEMORY_STATS.transformReply[2]>[0];
    const transformReply = MEMORY_STATS.transformReply[2];

    it('returns a plain object by default', () => {
      assert.deepEqual(transformReply(rawReply), {
        'peak.allocated': 1066416,
        'total.allocated': 1027064,
        'db.0': {
          'overhead.hashtable.main': 72,
          'overhead.hashtable.expires': 0
        },
        'overhead.total': 968712,
        'keys.count': 1,
        'dataset.percentage': 72.0899963378906,
        'peak.percentage': 96.3099975585938,
        'allocator-fragmentation.ratio': 1.27,
        'allocator-rss.ratio': 2.64,
        'rss-overhead.ratio': 1.1,
        fragmentation: 4.34,
        'fragmentation.bytes': 3363816
      });
    });

    it('keeps the DOUBLE typeMapping', () => {
      const stats = transformReply(rawReply, undefined, {
        [RESP_TYPES.DOUBLE]: String
      }) as unknown as Record<string, unknown>;

      assert.equal(stats['dataset.percentage'], '72.0899963378906');
      assert.equal(stats.fragmentation, '4.34');
    });

    it('honors the MAP typeMapping (Map)', () => {
      const stats = transformReply(rawReply, undefined, {
        [RESP_TYPES.MAP]: Map
      }) as unknown as Map<string, unknown>;

      assert.ok(stats instanceof Map);
      assert.equal(stats.get('keys.count'), 1);
      assert.equal(stats.get('fragmentation'), 4.34);
      assert.deepEqual(stats.get('db.0'), new Map([
        ['overhead.hashtable.main', 72],
        ['overhead.hashtable.expires', 0]
      ]));
    });

    it('honors the MAP typeMapping (Array)', () => {
      const reply = transformReply(rawReply, undefined, {
        [RESP_TYPES.MAP]: Array
      }) as unknown as Array<unknown>;

      assert.deepEqual(reply.slice(0, 12), [
        'peak.allocated', 1066416,
        'total.allocated', 1027064,
        'db.0', ['overhead.hashtable.main', 72, 'overhead.hashtable.expires', 0],
        'overhead.total', 968712,
        'keys.count', 1,
        'dataset.percentage', 72.0899963378906
      ]);
      assert.equal(reply.length, rawReply.length);
      assert.equal(reply[reply.indexOf('fragmentation') + 1], 4.34);
    });
  });

  testUtils.testWithClient('client.memoryStats RESP2 db.N', async client => {
    await client.set('key', 'value');
    const memoryStats = await client.memoryStats() as Record<string, unknown>;
    const db = memoryStats['db.0'] as Record<string, unknown>;
    assert.ok(!Array.isArray(db));
    assert.equal(typeof db['overhead.hashtable.main'], 'number');
  }, {
    ...GLOBAL.SERVERS.OPEN,
    clientOptions: {
      RESP: 2
    }
  });
});
