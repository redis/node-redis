import { strict as assert } from 'node:assert';
import testUtils, { GLOBAL } from '../test-utils';
import FUNCTION_LIST from './FUNCTION_LIST';
import { MATH_FUNCTION, loadMathFunction } from './FUNCTION_LOAD.spec';
import { parseArgs } from './generic-transformers';
import { RESP_TYPES } from '../RESP/decoder';

describe('FUNCTION LIST', () => {
  testUtils.isVersionGreaterThanHook([7]);

  describe('transformArguments', () => {
    it('simple', () => {
      assert.deepEqual(
        parseArgs(FUNCTION_LIST),
        ['FUNCTION', 'LIST']
      );
    });

    it('with LIBRARYNAME', () => {
      assert.deepEqual(
        parseArgs(FUNCTION_LIST, {
          LIBRARYNAME: 'patter*'
        }),
        ['FUNCTION', 'LIST', 'LIBRARYNAME', 'patter*']
      );
    });

    it('with an empty LIBRARYNAME', () => {
      assert.deepEqual(
        parseArgs(FUNCTION_LIST, {
          LIBRARYNAME: ''
        }),
        ['FUNCTION', 'LIST', 'LIBRARYNAME', '']
      );
    });

    it('with an empty Buffer LIBRARYNAME', () => {
      const libraryName = Buffer.alloc(0);
      assert.deepEqual(
        parseArgs(FUNCTION_LIST, {
          LIBRARYNAME: libraryName
        }),
        ['FUNCTION', 'LIST', 'LIBRARYNAME', libraryName]
      );
    });

    it('omits an undefined LIBRARYNAME', () => {
      assert.deepEqual(
        parseArgs(FUNCTION_LIST, {
          LIBRARYNAME: undefined
        }),
        ['FUNCTION', 'LIST']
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
      'functions', [rawFunction]
    ]] as unknown as Parameters<typeof FUNCTION_LIST.transformReply[2]>[0];

    it('returns plain objects by default', () => {
      assert.deepEqual(FUNCTION_LIST.transformReply[2](rawReply), [{
        library_name: 'math',
        engine: 'LUA',
        functions: [{
          name: 'square',
          description: null,
          flags: ['no-writes']
        }]
      }]);
    });

    it('honors the MAP typeMapping (Map)', () => {
      const [library] = FUNCTION_LIST.transformReply[2](rawReply, undefined, {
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
        FUNCTION_LIST.transformReply[2](rawReply, undefined, {
          [RESP_TYPES.MAP]: Array
        }),
        rawReply
      );
    });
  });

  testUtils.testWithClient('client.functionList', async client => {
    const [, reply] = await Promise.all([
      loadMathFunction(client),
      client.functionList()
    ]);

    assert.deepEqual(reply, [{
      library_name: MATH_FUNCTION.name,
      engine: MATH_FUNCTION.engine,
      functions: [{
        name: MATH_FUNCTION.library.square.NAME,
        description: null,
        flags: ['no-writes']
      }]
    }]);
  }, GLOBAL.SERVERS.OPEN);
});
