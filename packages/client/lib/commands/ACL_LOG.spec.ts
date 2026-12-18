import { strict as assert } from 'node:assert';
import testUtils, { GLOBAL } from '../test-utils';
import ACL_LOG from './ACL_LOG';
import { parseArgs } from './generic-transformers';
import { RESP_TYPES } from '../RESP/decoder';

describe('ACL LOG', () => {
  testUtils.isVersionGreaterThanHook([6]);

  describe('transformArguments', () => {
    it('simple', () => {
      assert.deepEqual(
        parseArgs(ACL_LOG),
        ['ACL', 'LOG']
      );
    });

    it('with count', () => {
      assert.deepEqual(
        parseArgs(ACL_LOG, 10),
        ['ACL', 'LOG', '10']
      );
    });
  });

  describe('transformReply', () => {
    const entry = [
      'count', 1,
      'reason', 'auth',
      'context', 'toplevel',
      'object', 'AUTH',
      'username', 'someuser',
      'age-seconds', '4.0960000000000001',
      'client-info', 'id=3 addr=127.0.0.1:57275 laddr=127.0.0.1:6379 fd=8 name= age=16 idle=0 flags=N db=0 sub=0 psub=0 ssub=0 multi=-1 qbuf=48 qbuf-free=16842 argv-mem=25 multi-mem=0 rbs=1024 rbp=0 obl=0 oll=0 omem=0 tot-mem=18737 events=r cmd=auth user=default redir=-1 resp=3',
      'entry-id', 0,
      'timestamp-created', 1675361492408,
      'timestamp-last-updated', 1675361492408
    ];
    const rawReply = [entry] as unknown as Parameters<typeof ACL_LOG.transformReply[2]>[0];
    const transformReply = ACL_LOG.transformReply[2];

    it('returns plain objects by default', () => {
      assert.deepEqual(transformReply(rawReply), [{
        count: 1,
        reason: 'auth',
        context: 'toplevel',
        object: 'AUTH',
        username: 'someuser',
        'age-seconds': 4.096,
        'client-info': entry[13],
        'entry-id': 0,
        'timestamp-created': 1675361492408,
        'timestamp-last-updated': 1675361492408
      }]);
    });

    it('does not add fields the server did not send', () => {
      // Redis 6.2 replies without entry-id, timestamp-created and timestamp-last-updated
      const [log] = transformReply(
        [entry.slice(0, 14)] as unknown as typeof rawReply
      ) as unknown as Array<Record<string, unknown>>;
      assert.deepEqual(Object.keys(log), [
        'count',
        'reason',
        'context',
        'object',
        'username',
        'age-seconds',
        'client-info'
      ]);
      assert.equal(log['age-seconds'], 4.096);
    });

    it('keeps the DOUBLE typeMapping for age-seconds', () => {
      const [log] = transformReply(rawReply, undefined, {
        [RESP_TYPES.DOUBLE]: String
      }) as unknown as Array<Record<string, unknown>>;

      assert.equal(log['age-seconds'], '4.0960000000000001');
    });

    it('honors the MAP typeMapping (Map)', () => {
      const [log] = transformReply(rawReply, undefined, {
        [RESP_TYPES.MAP]: Map
      }) as unknown as Array<Map<string, unknown>>;

      assert.ok(log instanceof Map);
      assert.equal(log.get('reason'), 'auth');
      assert.equal(log.get('age-seconds'), 4.096);
      assert.equal(log.get('timestamp-last-updated'), 1675361492408);
    });

    it('honors the MAP typeMapping (Array)', () => {
      const expected = [...entry];
      expected[11] = 4.096;
      assert.deepEqual(
        transformReply(rawReply, undefined, {
          [RESP_TYPES.MAP]: Array
        }),
        [expected]
      );
    });
  });

  testUtils.testWithClient('client.aclLog', async client => {
    // make sure to create one log
    await assert.rejects(
      client.auth({
        username: 'incorrect',
        password: 'incorrect'
      })
    );

    const logs = await client.aclLog();
    assert.ok(Array.isArray(logs));
    for (const log of logs) {
      assert.equal(typeof log.count, 'number');
      assert.equal(typeof log.reason, 'string');
      assert.equal(typeof log.context, 'string');
      assert.equal(typeof log.object, 'string');
      assert.equal(typeof log.username, 'string');
      assert.equal(typeof log['age-seconds'], 'number');
      assert.equal(typeof log['client-info'], 'string');
      if (testUtils.isVersionGreaterThan([7, 2])) {
        assert.equal(typeof log['entry-id'], 'number');
        assert.equal(typeof log['timestamp-created'], 'number');
        assert.equal(typeof log['timestamp-last-updated'], 'number');
      }
    }
  }, GLOBAL.SERVERS.OPEN);
});
