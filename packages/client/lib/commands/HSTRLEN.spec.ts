import { strict as assert } from 'node:assert';
import testUtils, { GLOBAL } from '../test-utils';
import HSTRLEN from './HSTRLEN';
import { parseArgs } from './generic-transformers';

describe('HSTRLEN', () => {
  it('transformArguments', () => {
    assert.deepEqual(
      parseArgs(HSTRLEN, 'key', 'field'),
      ['HSTRLEN', 'key', 'field']
    );
  });

  testUtils.testAll('hStrLen', async client => {
    assert.equal(
      await client.hStrLen('key', 'field'),
      0
    );
  }, {
    client: GLOBAL.SERVERS.OPEN,
    cluster: GLOBAL.CLUSTERS.OPEN
  });

  testUtils.testAll('hStrLen with an existing field', async client => {
    await client.hSet('key', 'field', 'value');

    assert.equal(
      await client.hStrLen('key', 'field'),
      5
    );
  }, {
    client: GLOBAL.SERVERS.OPEN,
    cluster: GLOBAL.CLUSTERS.OPEN
  });
});
