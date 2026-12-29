import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import net, { type AddressInfo, type Socket } from 'node:net';
import { RespVersions } from '../RESP/types';
import { RedisSentinelInternal } from './index';

/**
 * A master that predates RESP3: it rejects HELLO and speaks RESP2 only.
 * Records the name of every command it receives.
 */
async function createResp2OnlyMaster() {
  const commands: Array<string> = [];
  const sockets = new Set<Socket>();

  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('data', data => {
      for (const [, rawName] of data.toString().matchAll(/\*\d+\r\n\$\d+\r\n([^\r]+)\r\n/g)) {
        const name = rawName.toUpperCase();
        commands.push(name);
        switch (name) {
          case 'HELLO':
            socket.write("-ERR unknown command 'HELLO'\r\n");
            break;
          case 'SUBSCRIBE':
            socket.write('*3\r\n$9\r\nsubscribe\r\n$7\r\nchannel\r\n:1\r\n');
            break;
          default:
            socket.write('+OK\r\n');
        }
      }
    });
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  return {
    commands,
    node: { host: '127.0.0.1', port: (server.address() as AddressInfo).port },
    async close() {
      for (const socket of sockets) socket.destroy();
      server.close();
      await once(server, 'close');
    }
  };
}

describe('sentinel pub/sub client RESP version', () => {
  let master: Awaited<ReturnType<typeof createResp2OnlyMaster>>;
  let internal: RedisSentinelInternal<{}, {}, {}, RespVersions, {}>;

  beforeEach(async () => {
    master = await createResp2OnlyMaster();
  });

  afterEach(async () => {
    await internal.destroy();
    await master.close();
  });

  async function connectToMaster(RESP: RespVersions, nodeRESP?: RespVersions) {
    internal = new RedisSentinelInternal<{}, {}, {}, RespVersions, {}>({
      name: 'mymaster',
      sentinelRootNodes: [],
      RESP,
      nodeClientOptions: {
        ...(nodeRESP !== undefined && { RESP: nodeRESP }),
        socket: { reconnectStrategy: false }
      }
    }, 'sentinel-client-id');
    internal.on('error', () => {});

    await internal.transform({
      sentinelList: [],
      epoch: 0,
      sentinelToOpen: undefined,
      masterToOpen: master.node,
      replicasToClose: [],
      replicasToOpen: new Map()
    });
  }

  it('uses the RESP version of the sentinel', async () => {
    await connectToMaster(2);
    await internal.subscribe('channel', () => {});

    assert.ok(master.commands.includes('SUBSCRIBE'));
    assert.ok(!master.commands.includes('HELLO'));
  });

  it('prefers the RESP version of nodeClientOptions', async () => {
    await connectToMaster(3, 2);
    await internal.subscribe('channel', () => {});

    assert.ok(master.commands.includes('SUBSCRIBE'));
    assert.ok(!master.commands.includes('HELLO'));
  });
});
