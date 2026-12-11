import { strict as assert } from 'node:assert';
import { GLOBAL, testUtils } from './test-utils'


describe('EntraID authentication in cluster mode', () => {

  testUtils.testWithCluster('sendCommand', async cluster => {
    assert.equal(
      await cluster.sendCommand(undefined, true, ['PING']),
      'PONG'
    );
  }, GLOBAL.CLUSTERS.PASSWORD_WITH_REPLICAS);
})
