import { strict as assert } from 'node:assert';
import testUtils, { GLOBAL } from '../test-utils';
import MODULE_LIST from './MODULE_LIST';
import { parseArgs } from './generic-transformers';
import { RESP_TYPES } from '../RESP/decoder';

describe('MODULE LIST', () => {
  it('transformArguments', () => {
    assert.deepEqual(
      parseArgs(MODULE_LIST),
      ['MODULE', 'LIST']
    );
  });

  describe('transformReply', () => {
    const fields = ['name', 'search', 'ver', 81200, 'args', ['a', 'b']];
    const moduleMap = new Map<string, unknown>([
      ['name', 'search'], ['ver', 81200], ['args', ['a', 'b']]
    ]);

    it('honors the MAP typeMapping for flat RESP2 module entries', () => {
      assert.deepEqual(MODULE_LIST.transformReply[2]([fields], undefined, {
        [RESP_TYPES.MAP]: Map
      }), [moduleMap]);
      assert.deepEqual(MODULE_LIST.transformReply[2]([fields], undefined, {
        [RESP_TYPES.MAP]: Array
      }), [fields]);
    });

    it('keeps the mapped entries returned by the RESP3 decoder', () => {
      assert.deepEqual(MODULE_LIST.transformReply[3]([moduleMap], undefined, {
        [RESP_TYPES.MAP]: Map
      }), [moduleMap]);
      assert.deepEqual(MODULE_LIST.transformReply[3]([fields], undefined, {
        [RESP_TYPES.MAP]: Array
      }), [fields]);
    });
  });

  testUtils.testWithClient('client.moduleList', async client => {
    const reply = await client.moduleList();
    assert.ok(Array.isArray(reply));
    for (const module of reply) {
      assert.equal(typeof module.name, 'string');
      assert.equal(typeof module.ver, 'number');
    }
  }, GLOBAL.SERVERS.OPEN);

  testUtils.testWithClient('client.moduleList - structural assertion', async client => {
    const reply = await client.moduleList();
    // Reply must be an array of plain objects with at least name/ver, and may
    // expose additional fields the server sends (path, args, ...).
    assert.ok(Array.isArray(reply));
    for (const module of reply) {
      assert.ok(typeof module === 'object' && module !== null);
      assert.ok('name' in module && 'ver' in module);
      assert.equal(typeof module.name, 'string');
      assert.equal(typeof module.ver, 'number');
      assert.ok(!(module instanceof Map));
    }
  }, GLOBAL.SERVERS.OPEN);
});
