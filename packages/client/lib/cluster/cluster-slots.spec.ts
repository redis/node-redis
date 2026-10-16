import { strict as assert } from 'node:assert';
import { EventEmitter } from 'node:events';
import { RedisClusterClientOptions } from './index';
import RedisClusterSlots, { ShardNode } from './cluster-slots';
import RedisClient from '../client';

describe('RedisClusterSlots', () => {
  describe('initialization', () => {
    describe('clientSideCache validation', () => {
      const mockEmit = ((_event: string | symbol, ..._args: any[]): boolean => true) as EventEmitter['emit'];
      const clientSideCacheConfig = { ttl: 0, maxEntries: 0 };
      const rootNodes: Array<RedisClusterClientOptions> = [
        { socket: { host: 'localhost', port: 30001 } }
      ];

      it('should throw error when clientSideCache is enabled with RESP 2', () => {
        assert.throws(
          () => new RedisClusterSlots({
            rootNodes,
            clientSideCache: clientSideCacheConfig,
            RESP: 2 as const,
          }, mockEmit),
          new Error('Client Side Caching is only supported with RESP3')
        );
      });

      it('should throw error when clientSideCache is enabled with RESP undefined', () => {
        assert.throws(
          () => new RedisClusterSlots({
            rootNodes,
            clientSideCache: clientSideCacheConfig,
          }, mockEmit),
          new Error('Client Side Caching is only supported with RESP3')
        );
      });

      it('should not throw when clientSideCache is enabled with RESP 3', () => {
        assert.doesNotThrow(() =>
          new RedisClusterSlots({
            rootNodes,
            clientSideCache: clientSideCacheConfig,
            RESP: 3 as const,
          }, mockEmit)
        );
      });
    });
  });

  describe('getRandomNode', ()=> {
    it('should not enter infinite loop when no nodes', () => {
        const slots = new RedisClusterSlots({
          rootNodes: []
        }, () => true)
        slots.getRandomNode()
        slots.getRandomNode()
      });
  });

  describe('nodeClient', () => {
    it('should keep the newer connectPromise when an older connect settles', async () => {
      const connects: Array<() => void> = [];
      const originalConnect = RedisClient.prototype.connect;
      RedisClient.prototype.connect = function (this: any) {
        return new Promise(resolve => connects.push(() => resolve(this)));
      } as any;

      try {
        const slots = new RedisClusterSlots({ rootNodes: [] }, () => true);
        const node = { address: 'localhost:30001', host: 'localhost', port: 30001, readonly: false } as ShardNode<any, any, any, any, any>;

        const first = slots.nodeClient(node);
        // a demotion closes the client and clears the node
        node.client = undefined;
        node.connectPromise = undefined;
        const second = slots.nodeClient(node);
        assert.notEqual(first, second);

        connects[0]();
        await first;
        assert.equal(node.connectPromise, second);
        assert.equal(slots.nodeClient(node), second);

        connects[1]();
        assert.equal(await second, node.client);
        assert.equal(node.connectPromise, undefined);
      } finally {
        RedisClient.prototype.connect = originalConnect;
      }
    });
  });
});
