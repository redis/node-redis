import { strict as assert } from 'node:assert';
import testUtils, { GLOBAL } from '../test-utils';
import BACKUP_STATUS from './BACKUP_STATUS';
import { parseArgs } from './generic-transformers';
import { RESP_TYPES } from '../RESP/decoder';

interface BackupClient {
  backupAbort(): Promise<unknown>;
  backupCleanup(): Promise<unknown>;
}

async function resetBackup(client: BackupClient) {
  await client.backupAbort().catch(() => {});
  await client.backupCleanup();
}

describe('BACKUP STATUS', () => {
  it('transformArguments', () => {
    assert.deepEqual(
      parseArgs(BACKUP_STATUS),
      ['BACKUP', 'STATUS']
    );
  });

  describe('transformReply', () => {
    const rawReply = [
      'state', 'failed',
      'error', 'Backup aborted',
      'start_time', 1765000000,
      'end_time', 1765000005
    ] as unknown as Parameters<typeof BACKUP_STATUS.transformReply[2]>[0];
    const transformReply = BACKUP_STATUS.transformReply[2];

    it('returns a plain object by default', () => {
      assert.deepEqual(transformReply(rawReply), {
        state: 'failed',
        error: 'Backup aborted',
        start_time: 1765000000,
        end_time: 1765000005
      });
    });

    it('honors the MAP typeMapping (Map)', () => {
      const status = transformReply(rawReply, undefined, {
        [RESP_TYPES.MAP]: Map
      }) as unknown as Map<string, unknown>;

      assert.ok(status instanceof Map);
      assert.equal(status.get('state'), 'failed');
      assert.equal(status.get('end_time'), 1765000005);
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

  testUtils.testWithClient('client.backupStatus', async client => {
    await resetBackup(client);
    assert.deepEqual(
      await client.backupStatus(),
      {
        state: 'idle',
        error: '',
        start_time: 0,
        end_time: 0
      }
    );
  }, {
    ...GLOBAL.SERVERS.OPEN,
    minimumDockerVersion: [8, 10]
  });

  testUtils.testWithClient('client.backupStatus resp2', async client => {
    await resetBackup(client);
    assert.deepEqual(
      await client.backupStatus(),
      {
        state: 'idle',
        error: '',
        start_time: 0,
        end_time: 0
      }
    );
  }, {
    ...GLOBAL.SERVERS.OPEN,
    minimumDockerVersion: [8, 10],
    clientOptions: {
      RESP: 2
    }
  });
});
