import { strict as assert } from 'node:assert';
import testUtils, { GLOBAL } from '../test-utils';
import GET from './GET';
import { parseArgs } from '@redis/client/lib/commands/generic-transformers';

describe('JSON.GET', () => {
  describe('transformArguments', () => {
    it('simple', () => {
      assert.deepEqual(
        parseArgs(GET, 'key'),
        ['JSON.GET', 'key']
      );
    });

    describe('with path', () => {
      it('string', () => {
        assert.deepEqual(
          parseArgs(GET, 'key', { path: '$' }),
          ['JSON.GET', 'key', '$']
        );
      });

      it('array', () => {
        assert.deepEqual(
          parseArgs(GET, 'key', { path: ['$.1', '$.2'] }),
          ['JSON.GET', 'key', '$.1', '$.2']
        );
      });
    });
  });

  testUtils.testWithClient('client.json.get', async client => {
    assert.equal(
      await client.json.get('key'),
      null
    );

    await client.json.set('noderedis:users:1', '$', { name: 'Alice', age: 32, })
    const res = await client.json.get('noderedis:users:1');
    assert.equal(typeof res, 'object')
    assert.deepEqual(res, { name: 'Alice', age: 32, })

  }, GLOBAL.SERVERS.OPEN);

  testUtils.testWithClient('client.json.get with reviver', async client => {
    assert.equal(
      await client.json.get('key',{ reviver: ()=>{ assert.fail() } }),
      null
    );

    await client.json.set('noderedis:users:1', '$', { name: 'Alice', birthday: new Date('1998-02-12') });
    const res = await client.json.get('noderedis:users:1', { reviver: (key, value) => { if (key === 'birthday') return new Date(value); else return value; } });
    assert(typeof res === 'object' && res !== null && 'birthday' in res && res.birthday instanceof Date && res.birthday.getTime() === new Date('1998-02-12').getTime());

  }, GLOBAL.SERVERS.OPEN);

  testUtils.testWithClient('client.json.get with reviver and client-side caching', async client => {
    const birthday = '1998-02-12T00:00:00.000Z',
      reviver = (key: string, value: unknown) => key === 'birthday' ? new Date(value as string) : value;

    await client.json.set('plain-first', '$', { birthday });
    assert.deepEqual(await client.json.get('plain-first'), { birthday });
    assert.deepEqual(await client.json.get('plain-first', { reviver }), { birthday: new Date(birthday) });

    await client.json.set('revived-first', '$', { birthday });
    assert.deepEqual(await client.json.get('revived-first', { reviver }), { birthday: new Date(birthday) });
    assert.deepEqual(await client.json.get('revived-first'), { birthday });
  }, {
    ...GLOBAL.SERVERS.OPEN,
    clientOptions: {
      ...GLOBAL.SERVERS.OPEN.clientOptions,
      clientSideCache: {}
    }
  });

  testUtils.testWithClient('client.json.get keeps the class of revived values with client-side caching', async client => {
    class Money {
      constructor(readonly cents: number) {}
    }

    await client.json.set('key', '$', { price: 1999 });
    assert.deepEqual(
      await client.json.get('key', {
        reviver: (key: string, value: unknown) => key === 'price' ? new Money(value as number) : value
      }),
      { price: new Money(1999) }
    );
  }, {
    ...GLOBAL.SERVERS.OPEN,
    clientOptions: {
      ...GLOBAL.SERVERS.OPEN.clientOptions,
      clientSideCache: {}
    }
  });

  testUtils.testWithClient('client.multi().json.get with reviver', async client => {
    assert.equal(
      (await client.multi().json.get('key',{ reviver: ()=>{ assert.fail() } }).exec())[0],
      null
    );

    await client.json.set('noderedis:users:1', '$', { name: 'Alice', birthday: new Date('1998-02-12') });
    const res = (await client.multi().json.get('noderedis:users:1', { reviver: (key, value) => { if (key === 'birthday') return new Date(value); else return value; } }).exec())[0];
    assert(typeof res === 'object' && res !== null && 'birthday' in res && res.birthday instanceof Date && res.birthday.getTime() === new Date('1998-02-12').getTime());

  }, GLOBAL.SERVERS.OPEN);
  
  testUtils.testWithClient('client.json.get with path', async client => {
    await client.json.set('json:path:test', '$', {
      user: { name: 'Bob', age: 25 },
      count: 42
    });

    // Test JSONPath syntax ($ prefix) - returns array
    const jsonPathResult = await client.json.get('json:path:test', { path: '$.user' });
    assert.ok(Array.isArray(jsonPathResult), 'JSONPath $ syntax returns array');
    assert.equal(jsonPathResult.length, 1);
    assert.deepEqual(jsonPathResult[0], { name: 'Bob', age: 25 });

    // Test legacy path syntax (. prefix) - returns value directly (not array)
    const legacyPathResult = await client.json.get('json:path:test', { path: '.user' });
    assert.ok(!Array.isArray(legacyPathResult), 'Legacy . syntax should not return array');
    assert.deepEqual(legacyPathResult, { name: 'Bob', age: 25 });
  }, GLOBAL.SERVERS.OPEN);
});
