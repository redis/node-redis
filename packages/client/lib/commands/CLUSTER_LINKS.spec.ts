import { strict as assert } from 'node:assert';
import testUtils, { GLOBAL } from '../test-utils';
import CLUSTER_LINKS from './CLUSTER_LINKS';
import { parseArgs } from './generic-transformers';
import { RESP_TYPES } from '../RESP/decoder';

describe('CLUSTER LINKS', () => {
  testUtils.isVersionGreaterThanHook([7]);

  it('transformArguments', () => {
    assert.deepEqual(
      parseArgs(CLUSTER_LINKS),
      ['CLUSTER', 'LINKS']
    );
  });

  testUtils.testWithCluster('clusterNode.clusterLinks', async cluster => {
    const client = await cluster.nodeClient(cluster.masters[0]),
      links = await client.clusterLinks();
    assert.ok(Array.isArray(links));
    for (const link of links) {
      assert.equal(typeof link.direction, 'string');
      assert.equal(typeof link.node, 'string');
      assert.equal(typeof link['create-time'], 'number');
      assert.equal(typeof link.events, 'string');
      assert.equal(typeof link['send-buffer-allocated'], 'number');
      assert.equal(typeof link['send-buffer-used'], 'number');
    }
  }, GLOBAL.CLUSTERS.OPEN);

  describe('transformReply', () => {
    const rawReply = [[
      'direction', 'to',
      'node', '8149d745fa551e40764fecaf7cab9dbdf6b659ae',
      'create-time', 1639442739375,
      'events', 'rw',
      'send-buffer-allocated', 4512,
      'send-buffer-used', 0
    ]] as unknown as Parameters<typeof CLUSTER_LINKS.transformReply[2]>[0];

    it('returns plain objects by default', () => {
      assert.deepEqual(CLUSTER_LINKS.transformReply[2](rawReply), [{
        direction: 'to',
        node: '8149d745fa551e40764fecaf7cab9dbdf6b659ae',
        'create-time': 1639442739375,
        events: 'rw',
        'send-buffer-allocated': 4512,
        'send-buffer-used': 0
      }]);
    });

    it('honors the MAP typeMapping (Map)', () => {
      const [link] = CLUSTER_LINKS.transformReply[2](rawReply, undefined, {
        [RESP_TYPES.MAP]: Map
      }) as unknown as Array<Map<string, unknown>>;

      assert.ok(link instanceof Map);
      assert.equal(link.get('direction'), 'to');
      assert.equal(link.get('send-buffer-used'), 0);
    });

    it('honors the MAP typeMapping (Array)', () => {
      assert.deepEqual(
        CLUSTER_LINKS.transformReply[2](rawReply, undefined, {
          [RESP_TYPES.MAP]: Array
        }),
        rawReply
      );
    });
  });
});
