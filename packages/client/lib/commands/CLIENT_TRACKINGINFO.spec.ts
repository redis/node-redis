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

  describe('transformReply', () => {
    const rawReply = ['flags', ['off'], 'redirect', -1, 'prefixes', []] as unknown as Parameters<typeof CLIENT_TRACKINGINFO.transformReply[2]>[0];

    it('returns a plain object by default', () => {
      assert.deepEqual(
        CLIENT_TRACKINGINFO.transformReply[2](rawReply),
        {
          flags: ['off'],
          redirect: -1,
          prefixes: []
        }
      );
    });

    it('honours the MAP typeMapping (Map)', () => {
      assert.deepEqual(
        CLIENT_TRACKINGINFO.transformReply[2](rawReply, undefined, {
          [RESP_TYPES.MAP]: Map
        }),
        new Map<string, unknown>([
          ['flags', ['off']],
          ['redirect', -1],
          ['prefixes', []]
        ])
      );
    });

    it('honours the MAP typeMapping (Array)', () => {
      assert.deepEqual(
        CLIENT_TRACKINGINFO.transformReply[2](rawReply, undefined, {
          [RESP_TYPES.MAP]: Array
        }),
        rawReply
      );
    });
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
});
