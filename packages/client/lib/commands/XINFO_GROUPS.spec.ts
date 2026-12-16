import { strict as assert } from 'node:assert';
import testUtils, { GLOBAL } from '../test-utils';
import XINFO_GROUPS from './XINFO_GROUPS';
import { parseArgs } from './generic-transformers';
import { RESP_TYPES } from '../RESP/decoder';

describe('XINFO GROUPS', () => {
  it('transformArguments', () => {
    assert.deepEqual(
      parseArgs(XINFO_GROUPS, 'key'),
      ['XINFO', 'GROUPS', 'key']
    );
  });

  testUtils.testAll('xInfoGroups', async client => {
    const [, reply] = await Promise.all([
      client.xGroupCreate('key', 'group', '$', {
        MKSTREAM: true
      }),
      client.xInfoGroups('key')
    ]);
    
    assert.deepEqual(
      reply,
      [{
        name: 'group',
        consumers: 0,
        pending: 0,
        'last-delivered-id': '0-0',
        'entries-read': testUtils.isVersionGreaterThan([7, 0]) ? null : undefined,
        lag: testUtils.isVersionGreaterThan([7, 0]) ? 0 : undefined
      }]
    );
  }, {
    client: GLOBAL.SERVERS.OPEN,
    cluster: GLOBAL.CLUSTERS.OPEN
  });

  describe('transformReply', () => {
    const rawReply = [[
      'name', 'group',
      'consumers', 0,
      'pending', 0,
      'last-delivered-id', '0-0',
      'entries-read', null,
      'lag', 0
    ]] as unknown as Parameters<typeof XINFO_GROUPS.transformReply[2]>[0];

    it('returns plain objects by default', () => {
      assert.deepEqual(XINFO_GROUPS.transformReply[2](rawReply), [{
        name: 'group',
        consumers: 0,
        pending: 0,
        'last-delivered-id': '0-0',
        'entries-read': null,
        lag: 0
      }]);
    });

    it('honors the MAP typeMapping (Map)', () => {
      const [group] = XINFO_GROUPS.transformReply[2](rawReply, undefined, {
        [RESP_TYPES.MAP]: Map
      }) as unknown as Array<Map<string, unknown>>;

      assert.ok(group instanceof Map);
      assert.equal(group.get('name'), 'group');
      assert.equal(group.get('lag'), 0);
    });

    it('honors the MAP typeMapping (Array)', () => {
      assert.deepEqual(
        XINFO_GROUPS.transformReply[2](rawReply, undefined, {
          [RESP_TYPES.MAP]: Array
        }),
        rawReply
      );
    });
  });

  for (const RESP of [2, 3] as const) {
    testUtils.testWithClient(`xInfoGroups with Map typeMapping (RESP${RESP})`, async client => {
      await client.xGroupCreate('key', 'group', '$', {
        MKSTREAM: true
      });

      const [group] = await client
        .withTypeMapping({ [RESP_TYPES.MAP]: Map })
        .xInfoGroups('key');

      assert.ok(group instanceof Map);
      assert.equal(group.get('name'), 'group');
    }, {
      ...GLOBAL.SERVERS.OPEN,
      clientOptions: {
        RESP
      }
    });
  }
});
