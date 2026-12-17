import { strict as assert } from 'node:assert';
import testUtils, { GLOBAL } from '../test-utils';
import CLIENT_TRACKINGINFO from './CLIENT_TRACKINGINFO';
import { parseArgs } from './generic-transformers';
import { RESP_TYPES } from '../RESP/decoder';

describe('CLIENT TRACKINGINFO', () => {
  testUtils.isVersionGreaterThanHook([6, 2]);

  it('transformArguments', () => {
    assert.deepEqual(
      parseArgs(CLIENT_TRACKINGINFO),
      ['CLIENT', 'TRACKINGINFO']
    );
  });

  testUtils.testWithClient('client.clientTrackingInfo', async client => {
    assert.deepEqual(
      await client.clientTrackingInfo(),
      {
        flags: ['off'],
        redirect: -1,
        prefixes: []
      }
    );
  }, GLOBAL.SERVERS.OPEN);

  describe('transformReply', () => {
    const rawReply = [
      'flags', ['off'],
      'redirect', -1,
      'prefixes', []
    ] as unknown as Parameters<typeof CLIENT_TRACKINGINFO.transformReply[2]>[0];

    it('returns a plain object by default', () => {
      assert.deepEqual(CLIENT_TRACKINGINFO.transformReply[2](rawReply), {
        flags: ['off'],
        redirect: -1,
        prefixes: []
      });
    });

    it('honors the MAP typeMapping (Map)', () => {
      const info = CLIENT_TRACKINGINFO.transformReply[2](rawReply, undefined, {
        [RESP_TYPES.MAP]: Map
      }) as unknown as Map<string, unknown>;

      assert.ok(info instanceof Map);
      assert.equal(info.get('redirect'), -1);
    });

    it('keeps the flags an array with a SET typeMapping', () => {
      const info = CLIENT_TRACKINGINFO.transformReply[2](rawReply, undefined, {
        [RESP_TYPES.SET]: Set
      });

      assert.deepEqual(info.flags, ['off']);
    });

    it('honors the MAP typeMapping (Array)', () => {
      assert.deepEqual(
        CLIENT_TRACKINGINFO.transformReply[2](rawReply, undefined, {
          [RESP_TYPES.MAP]: Array
        }),
        rawReply
      );
    });
  });

  for (const RESP of [2, 3] as const) {
    testUtils.testWithClient(`clientTrackingInfo with Map typeMapping (RESP${RESP})`, async client => {
      const info = await client
        .withTypeMapping({ [RESP_TYPES.MAP]: Map })
        .clientTrackingInfo();

      assert.ok(info instanceof Map);
      assert.equal(info.get('redirect'), -1);
    }, {
      ...GLOBAL.SERVERS.OPEN,
      clientOptions: {
        RESP
      }
    });
  }
});
