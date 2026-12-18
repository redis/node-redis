import { strict as assert } from 'node:assert';
import testUtils, { GLOBAL } from '../test-utils';
import FUNCTION_LIST_WITHCODE from './FUNCTION_LIST_WITHCODE';
import { MATH_FUNCTION, loadMathFunction } from './FUNCTION_LOAD.spec';
import { parseArgs } from './generic-transformers';
import { RESP_TYPES } from '../RESP/decoder';

describe('FUNCTION LIST WITHCODE', () => {
  testUtils.isVersionGreaterThanHook([7]);

  describe('transformArguments', () => {
    it('simple', () => {
      assert.deepEqual(
        parseArgs(FUNCTION_LIST_WITHCODE),
        ['FUNCTION', 'LIST', 'WITHCODE']
      );
    });

    it('with LIBRARYNAME', () => {
      assert.deepEqual(
        parseArgs(FUNCTION_LIST_WITHCODE, {
          LIBRARYNAME: 'patter*'
        }),
        ['FUNCTION', 'LIST', 'LIBRARYNAME', 'patter*', 'WITHCODE']
      );
    });

    it('with an empty LIBRARYNAME', () => {
      assert.deepEqual(
        parseArgs(FUNCTION_LIST_WITHCODE, {
          LIBRARYNAME: ''
        }),
        ['FUNCTION', 'LIST', 'LIBRARYNAME', '', 'WITHCODE']
      );
    });
  });

  describe('transformReply', () => {
    const rawFunction = [
      'name', 'square',
      'description', null,
      'flags', ['no-writes']
    ];
    const rawReply = [[
      'library_name', 'math',
      'engine', 'LUA',
      'functions', [rawFunction],
      'library_code', 'return 1'
    ]] as unknown as Parameters<typeof FUNCTION_LIST_WITHCODE.transformReply[2]>[0];

    it('returns plain objects by default', () => {
      assert.deepEqual(FUNCTION_LIST_WITHCODE.transformReply[2](rawReply), [{
        library_name: 'math',
        engine: 'LUA',
        functions: [{
          name: 'square',
          description: null,
          flags: ['no-writes']
        }],
        library_code: 'return 1'
      }]);
    });

    it('honors the MAP typeMapping (Map)', () => {
      const [library] = FUNCTION_LIST_WITHCODE.transformReply[2](rawReply, undefined, {
        [RESP_TYPES.MAP]: Map
      }) as unknown as Array<Map<string, unknown>>;

      assert.ok(library instanceof Map);
      assert.equal(library.get('library_name'), 'math');
      const [fn] = library.get('functions') as Array<Map<string, unknown>>;
      assert.ok(fn instanceof Map);
      assert.equal(fn.get('name'), 'square');
      assert.deepEqual(fn.get('flags'), ['no-writes']);
    });

    it('honors the MAP typeMapping (Array)', () => {
      assert.deepEqual(
        FUNCTION_LIST_WITHCODE.transformReply[2](rawReply, undefined, {
          [RESP_TYPES.MAP]: Array
        }),
        rawReply
      );
    });
  });

  testUtils.testWithClient('client.functionListWithCode', async client => {
    const [, reply] = await Promise.all([
      loadMathFunction(client),
      client.functionListWithCode()
    ]);

    assert.deepEqual(reply, [{
      library_name: MATH_FUNCTION.name,
      engine: MATH_FUNCTION.engine,
      functions: [{
        name: MATH_FUNCTION.library.square.NAME,
        description: null,
        flags: ['no-writes']
      }],
      library_code: MATH_FUNCTION.code
    }]);
  }, GLOBAL.SERVERS.OPEN);
});
