import { strict as assert } from 'node:assert';
import FAILOVER from './FAILOVER';
import { parseArgs } from './generic-transformers';

describe('FAILOVER', () => {
  describe('transformArguments', () => {
    it('simple', () => {
      assert.deepEqual(
        parseArgs(FAILOVER),
        ['FAILOVER']
      );
    });

    describe('with TO', () => {
      it('simple', () => {
        assert.deepEqual(
          parseArgs(FAILOVER, {
            TO: {
              host: 'host',
              port: 6379
            }
          }),
          ['FAILOVER', 'TO', 'host', '6379']
        );
      });

      it('with FORCE', () => {
        // the server only accepts FORCE together with a TIMEOUT
        // ("FAILOVER with force option requires both a timeout and target HOST and IP")
        assert.deepEqual(
          parseArgs(FAILOVER, {
            TO: {
              host: 'host',
              port: 6379,
              FORCE: true
            },
            TIMEOUT: 1
          }),
          ['FAILOVER', 'TO', 'host', '6379', 'FORCE', 'TIMEOUT', '1']
        );
      });
    });

    it('with ABORT', () => {
      assert.deepEqual(
        parseArgs(FAILOVER, {
          ABORT: true
        }),
        ['FAILOVER', 'ABORT']
      );
    });

    it('with TIMEOUT', () => {
      assert.deepEqual(
        parseArgs(FAILOVER, {
          TIMEOUT: 1
        }),
        ['FAILOVER', 'TIMEOUT', '1']
      );
    });

    it('with TO and TIMEOUT', () => {
      assert.deepEqual(
        parseArgs(FAILOVER, {
          TO: {
            host: 'host',
            port: 6379
          },
          TIMEOUT: 1
        }),
        ['FAILOVER', 'TO', 'host', '6379', 'TIMEOUT', '1']
      );
    });
  });
});
