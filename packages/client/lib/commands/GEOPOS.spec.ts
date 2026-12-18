import { strict as assert } from 'node:assert';
import { RESP_TYPES } from '../RESP/decoder';
import testUtils, { GLOBAL } from '../test-utils';
import GEOPOS from './GEOPOS';
import { parseArgs } from './generic-transformers';

describe('GEOPOS', () => {
  describe('transformArguments', () => {
    it('single member', () => {
      assert.deepEqual(
        parseArgs(GEOPOS, 'key', 'member'),
        ['GEOPOS', 'key', 'member']
      );
    });

    it('multiple members', () => {
      assert.deepEqual(
        parseArgs(GEOPOS, 'key', ['1', '2']),
        ['GEOPOS', 'key', '1', '2']
      );
    });
  });

  testUtils.testAll('geoPos null', async client => {
    assert.deepEqual(
      await client.geoPos('key', 'member'),
      [null]
    );
  }, {
    client: GLOBAL.SERVERS.OPEN,
    cluster: GLOBAL.CLUSTERS.OPEN
  });

  for (const RESP of [2, 3] as const) {
    testUtils.testAll(`geoPos with member (RESP${RESP})`, async client => {
      const coordinates = {
        longitude: '-122.06429868936538696',
        latitude: '37.37749628831998194'
      };

      await client.geoAdd('key', {
        member: 'member',
        ...coordinates
      });

      const [position, missing] = await client.geoPos('key', ['member', 'missing']);
      assert.equal(missing, null);
      assert.ok(position);
      assert.equal(typeof position.longitude, 'number');
      assert.equal(typeof position.latitude, 'number');

      // Redis < 8 returns 14 decimal places, Redis 8+ returns 17.
      assert.ok(compareWithPrecision(position.longitude, coordinates.longitude, 13));
      assert.ok(compareWithPrecision(position.latitude, coordinates.latitude, 13));

      const [mapped] = await client
        .withTypeMapping({ [RESP_TYPES.DOUBLE]: String, [RESP_TYPES.BLOB_STRING]: Buffer })
        .geoPos('key', 'member');
      assert.ok(mapped);
      assert.equal(typeof mapped.longitude, 'string');
      assert.equal(typeof mapped.latitude, 'string');
      assert.equal(Number(mapped.longitude), position.longitude);
      assert.equal(Number(mapped.latitude), position.latitude);
    }, {
      client: { ...GLOBAL.SERVERS.OPEN, clientOptions: { RESP } },
      cluster: { ...GLOBAL.CLUSTERS.OPEN, clusterConfiguration: { RESP } }
    });
  }
});

describe('compareWithPrecision', () => {
  it('should match exact same numbers', () => {
    assert.strictEqual(
      compareWithPrecision('123.456789', '123.456789', 6),
      true
    );
  });

  it('should match when actual has more precision than needed', () => {
    assert.strictEqual(
      compareWithPrecision('123.456789123456', '123.456789', 6),
      true
    );
  });

  it('should match when expected has more precision than needed', () => {
    assert.strictEqual(
      compareWithPrecision('123.456789', '123.456789123456', 6),
      true
    );
  });

  it('should fail when decimals differ within precision', () => {
    assert.strictEqual(
      compareWithPrecision('123.456689', '123.456789', 6),
      false
    );
  });

  it('should handle negative numbers', () => {
    assert.strictEqual(
      compareWithPrecision('-122.06429868936538', '-122.06429868936539', 13),
      true
    );
  });

  it('should fail when integer parts differ', () => {
    assert.strictEqual(
      compareWithPrecision('124.456789', '123.456789', 6),
      false
    );
  });

  it('should handle zero decimal places', () => {
    assert.strictEqual(
      compareWithPrecision('123.456789', '123.456789', 0),
      true
    );
  });

  it('should handle numbers without decimal points', () => {
    assert.strictEqual(
      compareWithPrecision('123', '123', 6),
      true
    );
  });

  it('should handle one number without decimal point', () => {
    assert.strictEqual(
      compareWithPrecision('123', '123.000', 3),
      true
    );
  });

  it('should match Redis coordinates with different precision', () => {
    assert.strictEqual(
      compareWithPrecision(
        '-122.06429868936538696',
        '-122.06429868936539',
        13
      ),
      true
    );
  });

  it('should match Redis latitude with different precision', () => {
    assert.strictEqual(
      compareWithPrecision(
        '37.37749628831998194',
        '37.37749628831998',
        14
      ),
      true
    );
  });
});

export const compareWithPrecision = (actual: number | string, expected: string, decimals: number): boolean => {
  return Math.abs(Number(actual) - Number(expected)) < Math.pow(10, -decimals);
};
