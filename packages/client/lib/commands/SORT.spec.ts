import { strict as assert } from 'node:assert';
import testUtils, { GLOBAL } from '../test-utils';
import SORT from './SORT';
import SORT_STORE from './SORT_STORE';
import { parseArgs } from './generic-transformers';
import { BasicCommandParser } from '../client/parser';

describe('SORT', () => {
  describe('transformArguments', () => {
    it('simple', () => {
      assert.deepEqual(
        parseArgs(SORT, 'key'),
        ['SORT', 'key']
      );
    });

    it('with BY', () => {
      assert.deepEqual(
        parseArgs(SORT, 'key', {
          BY: 'pattern'
        }),
        ['SORT', 'key', 'BY', 'pattern']
      );
    });

    it('preserves empty BY and GET patterns', () => {
      assert.deepEqual(
        parseArgs(SORT, 'key', { BY: '', GET: '' }),
        ['SORT', 'key', 'BY', '', 'GET', '']
      );
    });

    it('with LIMIT', () => {
      assert.deepEqual(
        parseArgs(SORT, 'key', {
          LIMIT: {
            offset: 0,
            count: 1
          }
        }),
        ['SORT', 'key', 'LIMIT', '0', '1']
      );
    });

    describe('with GET', () => {
      it('string', () => {
        assert.deepEqual(
          parseArgs(SORT, 'key', {
            GET: 'pattern'
          }),
          ['SORT', 'key', 'GET', 'pattern']
        );
      });

      it('array', () => {
        assert.deepEqual(
          parseArgs(SORT, 'key', {
            GET: ['1', '2']
          }),
          ['SORT', 'key', 'GET', '1', 'GET', '2']
        );
      });
    });

    it('with DIRECTION', () => {
      assert.deepEqual(
        parseArgs(SORT, 'key', {
          DIRECTION: 'ASC'
        }),
        ['SORT', 'key', 'ASC']
      );
    });

    it('with ALPHA', () => {
      assert.deepEqual(
        parseArgs(SORT, 'key', {
          ALPHA: true
        }),
        ['SORT', 'key', 'ALPHA']
      );
    });

    describe('with keyPrefix', () => {
      it('prefixes BY and GET patterns without registering them as routing keys', () => {
        const parser = new BasicCommandParser('app:');
        SORT.parseCommand(parser, 'list', {
          BY: 'w_*',
          GET: ['#', 'n_*']
        });
        assert.deepEqual(
          parser.redisArgs,
          ['SORT', 'app:list', 'BY', 'app:w_*', 'GET', '#', 'GET', 'app:n_*']
        );
        assert.deepEqual(parser.keys, ['app:list']);
      });

      it('leaves wildcard-free BY values unprefixed, even with a wildcard keyPrefix', () => {
        const parser = new BasicCommandParser('tenant:*:');
        SORT.parseCommand(parser, 'list', {
          BY: 'nosort',
          GET: ['#', 'fixed']
        });
        assert.deepEqual(
          parser.redisArgs,
          ['SORT', 'tenant:*:list', 'BY', 'nosort', 'GET', '#', 'GET', 'fixed']
        );
        assert.deepEqual(parser.keys, ['tenant:*:list']);

        const emptyParser = new BasicCommandParser('tenant:*:');
        SORT.parseCommand(emptyParser, 'list', { BY: '' });
        assert.deepEqual(
          emptyParser.redisArgs,
          ['SORT', 'tenant:*:list', 'BY', '']
        );
      });

      it('leaves wildcard-free GET values unprefixed, even with a wildcard keyPrefix', () => {
        const parser = new BasicCommandParser('tenant:*:');
        SORT.parseCommand(parser, 'list', {
          GET: ['#', 'fixed', '', Buffer.from('fixed')]
        });
        assert.deepEqual(
          parser.redisArgs,
          ['SORT', 'tenant:*:list', 'GET', '#', 'GET', 'fixed', 'GET', '', 'GET', Buffer.from('fixed')]
        );
        assert.deepEqual(parser.keys, ['tenant:*:list']);
      });

      it('rejects wildcard SORT patterns when keyPrefix also contains a wildcard', () => {
        const message = /keyPrefix also contains '\*'/;

        assert.throws(
          () => SORT.parseCommand(new BasicCommandParser('tenant:*:'), 'list', { BY: 'w_*' }),
          message
        );
        assert.throws(
          () => SORT.parseCommand(new BasicCommandParser('tenant:*:'), 'list', { GET: ['#', 'n_*'] }),
          message
        );
        assert.throws(
          () => SORT.parseCommand(new BasicCommandParser(Buffer.from('tenant:*:')), 'list', { GET: Buffer.from('n_*') }),
          message
        );
      });

      it('prefixes the SORT STORE destination but not GET #', () => {
        const parser = new BasicCommandParser('app:');
        SORT_STORE.parseCommand(parser, 'list', 'out', {
          BY: 'w_*',
          GET: ['#', 'n_*']
        });
        assert.deepEqual(
          parser.redisArgs,
          ['SORT', 'app:list', 'BY', 'app:w_*', 'GET', '#', 'GET', 'app:n_*', 'STORE', 'app:out']
        );
        assert.deepEqual(parser.keys, ['app:list', 'app:out']);
      });
    });

    it('with BY, LIMIT, GET, DIRECTION, ALPHA', () => {
      assert.deepEqual(
        parseArgs(SORT, 'key', {
          BY: 'pattern',
          LIMIT: {
            offset: 0,
            count: 1
          },
          GET: 'pattern',
          DIRECTION: 'ASC',
          ALPHA: true
        }),
        ['SORT', 'key', 'BY', 'pattern', 'LIMIT', '0', '1', 'GET', 'pattern', 'ASC', 'ALPHA']
      );
    });
  });

  testUtils.testAll('sort', async client => {
    assert.deepEqual(
      await client.sort('key'),
      []
    );
  }, {
    client: GLOBAL.SERVERS.OPEN,
    cluster: GLOBAL.CLUSTERS.OPEN
  });
});
