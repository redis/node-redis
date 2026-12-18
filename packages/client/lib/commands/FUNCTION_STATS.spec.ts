import { strict as assert } from 'node:assert';
import testUtils, { GLOBAL } from '../test-utils';
import FUNCTION_STATS from './FUNCTION_STATS';
import { parseArgs } from './generic-transformers';
import { loadMathFunction } from './FUNCTION_LOAD.spec';
import { RESP_TYPES } from '../RESP/decoder';

describe('FUNCTION STATS', () => {
  testUtils.isVersionGreaterThanHook([7]);

  it('transformArguments', () => {
    assert.deepEqual(
      parseArgs(FUNCTION_STATS),
      ['FUNCTION', 'STATS']
    );
  });

  describe('transformReply', () => {
    const rawReply = [
      'running_script', [
        'name', 'square',
        'command', ['FCALL', 'square', '0', '2'],
        'duration_ms', 3
      ],
      'engines', [
        'LUA', ['libraries_count', 1, 'functions_count', 2]
      ]
    ] as unknown as Parameters<typeof FUNCTION_STATS.transformReply[2]>[0];
    const transformReply = FUNCTION_STATS.transformReply[2];

    it('returns plain objects by default', () => {
      assert.deepEqual(transformReply(rawReply), {
        running_script: {
          name: 'square',
          command: ['FCALL', 'square', '0', '2'],
          duration_ms: 3
        },
        engines: {
          LUA: {
            libraries_count: 1,
            functions_count: 2
          }
        }
      });
    });

    it('keeps a null running_script', () => {
      assert.deepEqual(
        transformReply([
          'running_script', null,
          'engines', []
        ] as unknown as typeof rawReply),
        {
          running_script: null,
          engines: {}
        }
      );
    });

    it('honors the MAP typeMapping (Map)', () => {
      const stats = transformReply(rawReply, undefined, {
        [RESP_TYPES.MAP]: Map
      }) as unknown as Map<string, unknown>;

      assert.ok(stats instanceof Map);
      const runningScript = stats.get('running_script') as Map<string, unknown>;
      assert.ok(runningScript instanceof Map);
      assert.equal(runningScript.get('duration_ms'), 3);
      const engines = stats.get('engines') as Map<string, Map<string, unknown>>;
      assert.ok(engines instanceof Map);
      const lua = engines.get('LUA');
      assert.ok(lua instanceof Map);
      assert.equal(lua.get('functions_count'), 2);
    });

    it('honors the MAP typeMapping (Array)', () => {
      assert.deepEqual(
        transformReply(rawReply, undefined, {
          [RESP_TYPES.MAP]: Array
        }),
        rawReply
      );
    });
  });

  testUtils.testWithClient('client.functionStats', async client => {
    const stats = await client.functionStats();
    assert.equal(stats.running_script, null);
    assert.equal(typeof stats.engines, 'object');
    for (const [engine, { libraries_count, functions_count }] of Object.entries(stats.engines)) {
      assert.equal(typeof engine, 'string');
      assert.equal(typeof libraries_count, 'number');
      assert.equal(typeof functions_count, 'number');
    }
  }, GLOBAL.SERVERS.OPEN);

  testUtils.testWithClient('structural assertion with loaded function', async client => {
    await loadMathFunction(client);
    const stats = await client.functionStats();

    // Structural assertion to catch RESP2 array vs RESP3 map differences
    assert.equal(stats.running_script, null);
    assert.ok(stats.engines);
    assert.equal(typeof stats.engines, 'object');
    assert.ok(!Array.isArray(stats.engines));

    // At least one engine (LUA) should exist with the loaded function
    const luaEngine = stats.engines['LUA'];
    assert.ok(luaEngine);

    // Deep structural check - ensures shape is {libraries_count: number, functions_count: number}
    assert.equal(Object.keys(luaEngine).length, 2);
    assert.ok('libraries_count' in luaEngine);
    assert.ok('functions_count' in luaEngine);
    assert.equal(typeof luaEngine.libraries_count, 'number');
    assert.equal(typeof luaEngine.functions_count, 'number');
    assert.ok(luaEngine.libraries_count >= 1);
    assert.ok(luaEngine.functions_count >= 1);
  }, GLOBAL.SERVERS.OPEN);
});
