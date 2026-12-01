import { strict as assert } from 'node:assert';
import net from 'node:net';
import RedisSentinel from './index';

function parseRespCommands(buffer: string): { commands: string[][]; rest: string } {
  const commands: string[][] = [];
  let offset = 0;

  while (offset < buffer.length) {
    if (buffer[offset] !== '*') break;
    const headerEnd = buffer.indexOf('\r\n', offset);
    if (headerEnd === -1) break;
    const count = Number(buffer.slice(offset + 1, headerEnd));
    let pos = headerEnd + 2;
    const args: string[] = [];
    let incomplete = false;

    for (let i = 0; i < count; i++) {
      if (pos >= buffer.length || buffer[pos] !== '$') {
        incomplete = true;
        break;
      }
      const lenEnd = buffer.indexOf('\r\n', pos);
      if (lenEnd === -1) {
        incomplete = true;
        break;
      }
      const len = Number(buffer.slice(pos + 1, lenEnd));
      const argStart = lenEnd + 2;
      const argEnd = argStart + len;
      if (argEnd + 2 > buffer.length) {
        incomplete = true;
        break;
      }
      args.push(buffer.slice(argStart, argEnd));
      pos = argEnd + 2;
    }

    if (incomplete) break;
    commands.push(args);
    offset = pos;
  }

  return { commands, rest: buffer.slice(offset) };
}

function createMockServer(onCommand: (socket: net.Socket, args: string[]) => void) {
  const sockets = new Set<net.Socket>();
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let buf = '';
    socket.on('data', chunk => {
      buf += chunk.toString('utf8');
      const { commands, rest } = parseRespCommands(buf);
      buf = rest;
      for (const args of commands) {
        onCommand(socket, args);
      }
    });
  });

  return {
    listen: () => new Promise<number>((resolve, reject) => {
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        resolve((server.address() as net.AddressInfo).port);
      });
    }),
    close: () => new Promise<void>(resolve => {
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
    })
  };
}

describe('RedisSentinel releaseClientLease', function () {
  this.timeout(10_000);

  it('replaces the dirty client and returns the master pool slot when client.resetIfDirty() rejects', async () => {
    let resetCalls = 0;
    let nextConnId = 0;
    const connIds = new WeakMap<net.Socket, number>();
    let watchConnId: number | undefined;
    let getConnId: number | undefined;

    const master = createMockServer((socket, args) => {
      let connId = connIds.get(socket);
      if (connId === undefined) {
        connId = ++nextConnId;
        connIds.set(socket, connId);
      }
      const cmd = args[0]?.toUpperCase();
      if (cmd === 'ROLE') {
        socket.write('*3\r\n$6\r\nmaster\r\n:0\r\n*0\r\n');
        return;
      }
      if (cmd === 'WATCH') {
        watchConnId = connId;
        socket.write('+OK\r\n');
        return;
      }
      if (cmd === 'RESET') {
        resetCalls++;
        socket.write('-ERR NOPERM reset denied\r\n');
        return;
      }
      if (cmd === 'GET' && args[1] === 'k') {
        getConnId = connId;
        socket.write('$2\r\nok\r\n');
        return;
      }
      if (cmd === 'PING') {
        socket.write('+PONG\r\n');
        return;
      }
      socket.write('+OK\r\n');
    });
    const masterPort = await master.listen();

    const sentinelServer = createMockServer((socket, args) => {
      const cmd = args[0]?.toUpperCase();
      const sub = args[1]?.toUpperCase();
      if (cmd === 'SENTINEL' && sub === 'MASTER') {
        const portStr = String(masterPort);
        socket.write(
          `*6\r\n$2\r\nip\r\n$9\r\n127.0.0.1\r\n$4\r\nport\r\n$${portStr.length}\r\n${portStr}\r\n$5\r\nflags\r\n$6\r\nmaster\r\n`
        );
        return;
      }
      if (cmd === 'SENTINEL' && (sub === 'SENTINELS' || sub === 'REPLICAS')) {
        socket.write('*0\r\n');
        return;
      }
      if (cmd === 'PSUBSCRIBE') {
        args.slice(1).forEach((pattern, idx) => {
          socket.write(
            `*3\r\n$10\r\npsubscribe\r\n$${Buffer.byteLength(pattern)}\r\n${pattern}\r\n:${idx + 1}\r\n`
          );
        });
        return;
      }
      if (cmd === 'PING') {
        socket.write('+PONG\r\n');
        return;
      }
      socket.write('+OK\r\n');
    });
    const sentinelPort = await sentinelServer.listen();

    const sentinel = RedisSentinel.create({
      name: 'mymaster',
      sentinelRootNodes: [{ host: '127.0.0.1', port: sentinelPort }],
      masterPoolSize: 1,
      sentinelClientOptions: {
        disableClientInfo: true,
        RESP: 2
      },
      nodeClientOptions: {
        disableClientInfo: true,
        RESP: 2
      }
    });
    sentinel.on('error', () => {});

    try {
      await sentinel.connect();

      // Leave the leased master client dirty (WATCH without EXEC/UNWATCH).
      // When use() releases the lease, resetIfDirty() sends RESET which fails.
      await assert.rejects(
        sentinel.use(async client => {
          await client.watch('k');
        }),
        /NOPERM reset denied/
      );
      assert.equal(resetCalls, 1, 'RESET should have been attempted on dirty lease release');

      // With masterPoolSize: 1, if the lease slot was leaked on reset failure,
      // this subsequent command would hang forever waiting for a master slot.
      const value = await Promise.race([
        sentinel.get('k'),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('sentinel.get() hung: master pool slot was leaked')), 2000)
        )
      ]);
      assert.equal(value, 'ok');
      assert.ok(watchConnId !== undefined && getConnId !== undefined);
      assert.notEqual(
        getConnId,
        watchConnId,
        'subsequent command must run on a fresh replacement connection, not the failed-reset connection'
      );
    } finally {
      sentinel.destroy();
      await sentinelServer.close();
      await master.close();
    }
  });
});
