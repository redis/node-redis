import { strict as assert } from 'node:assert';
import testUtils, { GLOBAL } from '../test-utils';
import SPELLCHECK from './SPELLCHECK';
import { parseArgs } from '@redis/client/lib/commands/generic-transformers';
import { RESP_TYPES } from '@redis/client';
import { DEFAULT_DIALECT } from '../dialect/default';

describe('FT.SPELLCHECK', () => {
  describe('transformArguments', () => {
    it('without options', () => {
      assert.deepEqual(
        parseArgs(SPELLCHECK, 'index', 'query'),
        ['FT.SPELLCHECK', 'index', 'query', 'DIALECT', DEFAULT_DIALECT]
      );
    });

    it('with DISTANCE', () => {
      assert.deepEqual(
        parseArgs(SPELLCHECK, 'index', 'query', {
          DISTANCE: 2
        }),
        ['FT.SPELLCHECK', 'index', 'query', 'DISTANCE', '2', 'DIALECT', DEFAULT_DIALECT]
      );
    });

    describe('with TERMS', () => {
      it('single', () => {
        assert.deepEqual(
          parseArgs(SPELLCHECK, 'index', 'query', {
            TERMS: {
              mode: 'INCLUDE',
              dictionary: 'dictionary'
            }
          }),
          ['FT.SPELLCHECK', 'index', 'query', 'TERMS', 'INCLUDE', 'dictionary', 'DIALECT', DEFAULT_DIALECT]
        );
      });

      it('multiple', () => {
        assert.deepEqual(
          parseArgs(SPELLCHECK, 'index', 'query', {
            TERMS: [{
              mode: 'INCLUDE',
              dictionary: 'include'
            }, {
              mode: 'EXCLUDE',
              dictionary: 'exclude'
            }]
          }),
          ['FT.SPELLCHECK', 'index', 'query', 'TERMS', 'INCLUDE', 'include', 'TERMS', 'EXCLUDE', 'exclude', 'DIALECT', DEFAULT_DIALECT]
        );
      });
    });

    it('with DIALECT', () => {
      assert.deepEqual(
        parseArgs(SPELLCHECK, 'index', 'query', {
          DIALECT: 1
        }),
        ['FT.SPELLCHECK', 'index', 'query', 'DIALECT', '1']
      );
    });
  });

  describe('transformReply', () => {
    it('does not swap numeric or empty suggestion terms with scores in RESP3 array tuples', () => {
      const reply = SPELLCHECK.transformReply[3]({
        results: {
          yr: [
            ['2026', 0.5],
            ['', 0.25]
          ]
        }
      } as never);

      assert.deepEqual(reply, [{
        term: 'yr',
        suggestions: [
          { score: 0.5, suggestion: '2026' },
          { score: 0.25, suggestion: '' }
        ]
      }]);
    });

    it('honors the DOUBLE typeMapping in RESP2 and RESP3 replies', () => {
      const typeMapping = { [RESP_TYPES.DOUBLE]: String };

      assert.deepEqual(
        SPELLCHECK.transformReply[2](
          [['TERM', 'quer', [['0.4096000000000001', 'query']]]],
          undefined,
          typeMapping
        ),
        [{
          term: 'quer',
          suggestions: [{
            score: '0.4096000000000001' as unknown as number,
            suggestion: 'query'
          }]
        }]
      );

      assert.deepEqual(
        SPELLCHECK.transformReply[3](
          { results: { quer: [{ query: '0.4096000000000001' }] } } as never,
          undefined,
          typeMapping
        ),
        [{
          term: 'quer',
          suggestions: [{
            score: '0.4096000000000001' as unknown as number,
            suggestion: 'query'
          }]
        }]
      );

      assert.deepEqual(
        SPELLCHECK.transformReply[3](
          ['results', ['yr', [['2026', '0.5']]]] as never,
          undefined,
          { [RESP_TYPES.MAP]: Array, [RESP_TYPES.DOUBLE]: String }
        ),
        [{
          term: 'yr',
          suggestions: [{
            score: '0.5' as unknown as number,
            suggestion: '2026'
          }]
        }]
      );
    });
  });

  testUtils.testWithClient('client.ft.spellCheck', async client => {
    const [,, reply] = await Promise.all([
      client.ft.create('index', {
        field: 'TEXT'
      }),
      client.hSet('key', 'field', 'query'),
      client.ft.spellCheck('index', 'quer')
    ]);

    assert.deepEqual(reply, [{
      term: 'quer',
      suggestions: [{
        score: 1,
        suggestion: 'query'
      }]
    }]);
  }, GLOBAL.SERVERS.OPEN);
});
