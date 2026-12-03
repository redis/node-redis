import { strict as assert } from 'node:assert';
import { spy, stub } from 'sinon';
import { once } from 'node:events';
import net from 'node:net';
import RedisClient from './index';
import RedisSocket, { RedisSocketOptions } from './socket';
import testUtils, { GLOBAL } from '../test-utils';
import { setTimeout } from 'timers/promises';
import { ClientClosedError, ReconnectStrategyError, SocketClosedUnexpectedlyError } from '../errors';

describe('Socket', () => {
  const CLIENT_ID = 'test-client-id';

  function createSocket(options: RedisSocketOptions): RedisSocket {
    const socket = new RedisSocket(() => Promise.resolve(), CLIENT_ID, options);

    socket.on('error', () => {
      // ignore errors
    });

    return socket;
  }

  // How the client tears the socket down: destroy(), or close() once nothing is left to drain
  const shutdowns = {
    destroy: (socket: RedisSocket) => socket.destroy(),
    close: (socket: RedisSocket) => {
      socket.close();
      socket.destroySocket();
    }
  };

  for (const [name, shutdown] of Object.entries(shutdowns)) {
    it(`does not connect after ${name} while TCP connection is pending`, async () => {
      const transport = new net.Socket();
      const createConnection = stub(net, 'createConnection').returns(transport);
      const initiator = spy(async () => {});
      const socket = new RedisSocket(initiator, CLIENT_ID, { reconnectStrategy: 0 });
      const events: string[] = [];
      for (const event of ['connect', 'ready', 'error', 'reconnecting']) {
        socket.on(event, () => events.push(event));
      }

      try {
        const connecting = socket.connect();
        shutdown(socket);
        transport.emit('connect');

        await assert.rejects(connecting, ClientClosedError);
        assert.equal(socket.isOpen, false);
        assert.equal(socket.isReady, false);
        assert.equal(transport.destroyed, true);
        assert.equal(initiator.callCount, 0);
        assert.deepEqual(events, []);
      } finally {
        transport.destroy();
        createConnection.restore();
      }
    });

    it(`does not reconnect after ${name} while replacement TCP connection is pending`, async () => {
      const transport = new net.Socket();
      const replacement = new net.Socket();
      const createConnection = stub(net, 'createConnection').returns(replacement);
      createConnection.onFirstCall().returns(transport);
      const initiator = spy(async () => {});
      const socket = new RedisSocket(initiator, CLIENT_ID, { reconnectStrategy: 0 });
      const events: string[] = [];
      for (const event of ['connect', 'ready', 'error', 'reconnecting']) {
        socket.on(event, () => events.push(event));
      }

      try {
        const connecting = socket.connect();
        transport.emit('connect');
        await connecting;
        assert.equal(socket.isReady, true);

        events.length = 0;
        transport.emit('error', new Error('Connection lost'));
        assert.deepEqual(events, ['error', 'reconnecting']);
        assert.equal(createConnection.callCount, 2);
        assert.equal(socket.isReady, false);
        assert.equal(replacement.destroyed, false);

        shutdown(socket);
        events.length = 0;
        replacement.emit('connect');
        await new Promise<void>(resolve => setImmediate(resolve));

        assert.equal(replacement.destroyed, true, 'late replacement socket must be destroyed');
        assert.equal(socket.isOpen, false);
        assert.equal(socket.isReady, false);
        assert.equal(initiator.callCount, 1);
        assert.deepEqual(events, []);
      } finally {
        socket.destroy();
        transport.destroy();
        replacement.destroy();
        createConnection.restore();
      }
    });
  }

  it('lets a pending TCP connection connect after close() while still draining', async () => {
    const transport = new net.Socket();
    const createConnection = stub(net, 'createConnection').returns(transport);
    const initiator = spy(async () => {});
    const socket = new RedisSocket(initiator, CLIENT_ID, { reconnectStrategy: 0 });

    try {
      const connecting = socket.connect();
      socket.close();
      transport.emit('connect');
      await connecting;

      assert.equal(socket.isOpen, false);
      assert.equal(socket.isReady, true);
      assert.equal(transport.destroyed, false);
      assert.equal(initiator.callCount, 1);
    } finally {
      socket.destroy();
      transport.destroy();
      createConnection.restore();
    }
  });

  describe('reconnectStrategy', () => {
    it('false', async () => {
      const socket = createSocket({
        host: 'error',
        connectTimeout: 1,
        reconnectStrategy: false
      });

      await assert.rejects(socket.connect());

      assert.equal(socket.isOpen, false);
    });

    it('0', async () => {
      const socket = createSocket({
        host: 'error',
        connectTimeout: 1,
        reconnectStrategy: 0
      });

      socket.connect();
      await once(socket, 'error');
      assert.equal(socket.isOpen, true);
      assert.equal(socket.isReady, false);
      socket.destroy();
      assert.equal(socket.isOpen, false);
    });

    it('custom strategy', async () => {
      const numberOfRetries = 3;

      const reconnectStrategy = spy((retries: number) => {
        assert.equal(retries + 1, reconnectStrategy.callCount);

        if (retries === numberOfRetries) return new Error(`${numberOfRetries}`);

        return 0;
      });

      const socket = createSocket({
        host: 'error',
        connectTimeout: 1,
        reconnectStrategy
      });

      await assert.rejects(socket.connect(), {
        message: `${numberOfRetries}`
      });

      assert.equal(socket.isOpen, false);
    });

    it('should handle errors', async () => {
      const socket = createSocket({
        host: 'error',
        connectTimeout: 1,
        reconnectStrategy(retries: number) {
          if (retries === 1) return new Error('done');
          throw new Error();
        }
      });

      await assert.rejects(socket.connect());

      assert.equal(socket.isOpen, false);
    });

    it('retry counter is sequential after a post-ready socket loss', async () => {
      const connections: net.Socket[] = [];
      const server = net.createServer(conn => {
        conn.on('error', () => { /* ignore */ });
        connections.push(conn);
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as net.AddressInfo;

      try {
        const retriesSeen: number[] = [];
        const socket = createSocket({
          host: '127.0.0.1',
          port,
          reconnectStrategy(retries) {
            retriesSeen.push(retries);
            if (retries >= 2) return new Error('done');
            return 0;
          }
        });

        // The no-op initiator lets the client turn ready before the server
        // accepts, so wait for the server side of the connection too.
        const accepted = once(server, 'connection');
        await socket.connect();
        assert.equal(socket.isReady, true, 'socket.isReady');
        const [conn] = await accepted as [net.Socket];

        // Close before destroying so reconnects fail with ECONNREFUSED rather
        // than briefly succeeding (initiator microtask beats the server RST).
        server.close();
        conn.destroy();

        await new Promise<void>(resolve => socket.once('terminated', () => resolve()));

        assert.deepEqual(retriesSeen, [0, 1, 2], 'retry counter must not reset to 0 after a post-ready socket loss');
      } finally {
        for (const conn of connections) conn.destroy();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    });
  });

  describe('terminated event (#2948)', () => {
    it('should emit `terminated` when reconnectStrategy gives up on the initial connection', async () => {
      const socket = createSocket({
        host: 'error',
        connectTimeout: 1,
        reconnectStrategy: false
      });

      const events: string[] = [];
      let terminatedCause: Error | undefined;
      socket.on('terminated', cause => {
        events.push('terminated');
        terminatedCause = cause;
      });
      socket.on('error', () => events.push('error'));

      await assert.rejects(socket.connect());

      assert.ok(terminatedCause instanceof Error);
      assert.deepEqual(events.slice(-2), ['terminated', 'error']);
      assert.equal(socket.isOpen, false);
    });

    it('should emit `terminated` with the wrapped error when a custom reconnectStrategy gives up', async () => {
      const reconnectStrategy = spy((retries: number) => {
        if (retries === 1) return new Error('done');
        return 0;
      });

      const socket = createSocket({
        host: 'error',
        connectTimeout: 1,
        reconnectStrategy
      });

      const events: string[] = [];
      let terminatedCause: Error | undefined;
      socket.on('terminated', cause => {
        events.push('terminated');
        terminatedCause = cause;
      });
      socket.on('error', () => events.push('error'));

      await assert.rejects(socket.connect());

      assert.ok(terminatedCause instanceof ReconnectStrategyError, 'terminated cause should be a ReconnectStrategyError');
      assert.deepEqual(events.slice(-2), ['terminated', 'error']);
    });

    it('should emit `terminated` — not just `error` — when the connection is lost after being ready', async () => {
      // This is the scenario from #2948: `error` fires on *every* disconnect,
      // including ones the client is about to retry, so a listener can't tell
      // "still retrying" apart from "reconnectStrategy gave up, this client
      // is dead". Before this fix, losing an already-ready connection only
      // ever emitted `error`, indistinguishable from a transient one.
      const connections: net.Socket[] = [];
      const server = net.createServer(conn => {
        conn.on('error', () => { /* ignore */ });
        connections.push(conn);
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as net.AddressInfo;
      const firstConnection = once(server, 'connection') as Promise<[net.Socket]>;

      try {
        const socket = createSocket({
          host: '127.0.0.1',
          port,
          // Give up as soon as the live connection dies, instead of retrying.
          reconnectStrategy: false
        });

        await socket.connect();
        assert.equal(socket.isReady, true, 'socket.isReady');

        const events: string[] = [];
        let terminatedCause: Error | undefined;
        socket.on('terminated', cause => {
          events.push('terminated');
          terminatedCause = cause;
        });
        socket.on('error', () => events.push('error'));

        const [conn] = await firstConnection;
        conn.destroy();
        const [errCause] = await once(socket, 'error') as [Error];

        assert.deepEqual(events, ['terminated', 'error']);
        assert.equal(terminatedCause, errCause, 'terminated should carry the same cause as error');
        assert.equal(socket.isOpen, false, 'socket.isOpen');
      } finally {
        for (const conn of connections) conn.destroy();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    });

    it('should not emit `terminated` when the reconnectStrategy schedules a retry', async () => {
      const socket = createSocket({
        host: 'error',
        connectTimeout: 1,
        reconnectStrategy: 0
      });

      let terminatedCount = 0;
      socket.on('terminated', () => terminatedCount++);

      socket.connect();
      await once(socket, 'error');
      assert.equal(socket.isOpen, true);
      assert.equal(terminatedCount, 0, 'terminated must not fire while still retrying');

      socket.destroy();
    });

    it('should not reconnect when an error listener destroys the socket', async () => {
      const connections: net.Socket[] = [];
      const server = net.createServer(conn => {
        conn.on('error', () => { /* ignore */ });
        connections.push(conn);
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as net.AddressInfo;
      const firstConnection = once(server, 'connection') as Promise<[net.Socket]>;

      try {
        const socket = createSocket({
          host: '127.0.0.1',
          port,
          reconnectStrategy: 0
        });
        socket.on('error', () => socket.destroy());

        await socket.connect();
        const [conn] = await firstConnection;
        conn.destroy();
        await once(socket, 'end');
        await setTimeout(10);

        assert.equal(connections.length, 1, 'destroyed socket must not reconnect');
        assert.equal(socket.isOpen, false, 'socket.isOpen');
      } finally {
        for (const conn of connections) conn.destroy();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    });

    it('should emit `terminated` before `error` when the handshake fails', async () => {
      const connections: net.Socket[] = [];
      const server = net.createServer(conn => {
        conn.on('error', () => { /* ignore */ });
        connections.push(conn);
        setImmediate(() => conn.destroy());
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as net.AddressInfo;

      try {
        const socket = new RedisSocket(() => new Promise(() => { /* wait for socket failure */ }), CLIENT_ID, {
          host: '127.0.0.1',
          port,
          reconnectStrategy: false
        });
        const events: string[] = [];
        socket.on('terminated', () => events.push('terminated'));
        socket.on('error', () => events.push('error'));

        await assert.rejects(socket.connect());

        assert.deepEqual(events, ['terminated', 'error']);
      } finally {
        for (const conn of connections) conn.destroy();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    });
  });

  describe('initiator interruption (#3346)', () => {
    it('should keep retrying when the socket dies while the initiator is suspended', async () => {
      const connections: net.Socket[] = [];
      const server = net.createServer(conn => {
        conn.on('error', () => { /* ignore */ });
        connections.push(conn);
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as net.AddressInfo;
      const firstConnection = once(server, 'connection') as Promise<[net.Socket]>;

      try {
        let attempts = 0;
        const socket = new RedisSocket(() => {
          attempts += 1;
          if (attempts === 1) {
            // Simulate an initiator suspended on async work (DNS resolution,
            // credentials provider) when the server drops the connection: the
            // returned promise never settles on its own, just like handshake
            // commands enqueued after the socket already died.
            firstConnection.then(([conn]) => conn.destroy());
            return new Promise(() => { /* never settles */ });
          }
          return Promise.resolve();
        }, CLIENT_ID, {
          host: '127.0.0.1',
          port,
          reconnectStrategy: 0
        });

        const events: string[] = [];
        for (const event of ['error', 'reconnecting', 'ready'] as const) {
          socket.on(event, () => events.push(event));
        }
        socket.on('error', () => { /* ignore */ });

        // Without the in-flight failure guard this never resolves: the retry
        // loop stays suspended inside the abandoned initiator forever.
        await socket.connect();

        assert.equal(attempts, 2, 'initiator must run again on the new socket');
        assert.equal(socket.isReady, true, 'socket.isReady');
        assert.ok(events.includes('reconnecting'), 'must emit reconnecting');

        socket.destroy();
      } finally {
        for (const conn of connections) conn.destroy();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    });

    it('should retry (not crash) when the initiator throws synchronously', async () => {
      const server = net.createServer();
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as net.AddressInfo;

      // A synchronous throw must be routed through the socket-death race and
      // turned into a rejected attempt. If it escapes #initiateWhileSocketAlive
      // before the race is built, the socketDied listeners leak and the reject
      // they fire on the subsequent destroy() surfaces as an unhandled rejection.
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);

      try {
        let attempts = 0;
        const socket = new RedisSocket(() => {
          attempts += 1;
          if (attempts === 1) throw new Error('sync initiator failure');
          return Promise.resolve();
        }, CLIENT_ID, {
          host: '127.0.0.1',
          port,
          reconnectStrategy: 0
        });
        socket.on('error', () => { /* ignore */ });

        await socket.connect();

        assert.equal(attempts, 2, 'initiator must run again after a synchronous throw');
        assert.equal(socket.isReady, true, 'socket.isReady');

        socket.destroy();
        // let any leaked listener / stray rejection settle before asserting
        await setTimeout(0);
        assert.deepEqual(unhandled, [], 'must not produce an unhandled rejection');
      } finally {
        process.removeListener('unhandledRejection', onUnhandled);
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    });

    it('should not emit error/reconnecting when destroyed while the initiator is suspended', async () => {
      const connections: net.Socket[] = [];
      const server = net.createServer(conn => {
        conn.on('error', () => { /* ignore */ });
        connections.push(conn);
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as net.AddressInfo;

      try {
        let suspended!: () => void;
        const initiatorSuspended = new Promise<void>(resolve => { suspended = resolve; });
        const socket = new RedisSocket(() => {
          // Suspend forever so the destroy() below races an in-flight initiator.
          suspended();
          return new Promise(() => { /* never settles */ });
        }, CLIENT_ID, {
          host: '127.0.0.1',
          port,
          reconnectStrategy: 0
        });

        const events: string[] = [];
        for (const event of ['error', 'reconnecting'] as const) {
          socket.on(event, () => events.push(event));
        }
        socket.on('error', () => { /* ignore */ });

        const connectPromise = socket.connect();
        await initiatorSuspended;
        socket.destroy();

        await assert.rejects(connectPromise);
        assert.deepEqual(events, [], 'must not emit error/reconnecting on intentional destroy');
        assert.equal(socket.isOpen, false, 'socket.isOpen');
      } finally {
        for (const conn of connections) conn.destroy();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    });
  });

  describe('write', () => {
    function captureUnderlyingSocket() {
      const original = net.createConnection;
      const captured: { socket?: net.Socket } = {};
      const target = net as unknown as { createConnection: unknown };
      target.createConnection = (...args: unknown[]) => {
        const s = (original as unknown as (...a: unknown[]) => net.Socket).apply(net, args);
        captured.socket = s;
        return s;
      };
      return {
        captured,
        restore() {
          target.createConnection = original;
        }
      };
    }

    async function withConnectedSocket(
      fn: (socket: RedisSocket, underlying: net.Socket) => Promise<void>
    ) {
      const server = net.createServer();
      server.on('connection', conn => conn.on('error', () => { /* ignore */ }));
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as net.AddressInfo;

      const capture = captureUnderlyingSocket();
      try {
        const socket = createSocket({
          host: '127.0.0.1',
          port,
          reconnectStrategy: false
        });

        await socket.connect();
        assert.ok(capture.captured.socket, 'captured underlying socket');

        try {
          await fn(socket, capture.captured.socket!);
        } finally {
          // Tear down the connection so server.close() doesn't wait for it.
          capture.captured.socket?.destroy();
        }
      } finally {
        capture.restore();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    }

    it('should short-circuit when the underlying socket is no longer writable (#3282)', async () => {
      await withConnectedSocket(async (socket, underlying) => {
        Object.defineProperty(underlying, 'writable', {
          value: false,
          configurable: true
        });

        const writeSpy = spy(underlying, 'write');
        socket.write([[Buffer.from('PING\r\n')]]);
        assert.equal(writeSpy.callCount, 0, 'must not call write on a non-writable socket');
      });
    });

    it('should swallow synchronous EPIPE from net.Socket.write (#3282)', async () => {
      await withConnectedSocket(async (socket, underlying) => {
        underlying.write = (() => {
          const err: NodeJS.ErrnoException = new Error('write EPIPE');
          err.code = 'EPIPE';
          throw err;
        }) as net.Socket['write'];

        assert.doesNotThrow(() =>
          socket.write([[Buffer.from('PING\r\n')]])
        );
      });
    });

    it('should rethrow non-EPIPE errors from net.Socket.write', async () => {
      await withConnectedSocket(async (socket, underlying) => {
        underlying.write = (() => {
          throw new Error('boom');
        }) as net.Socket['write'];

        assert.throws(
          () => socket.write([[Buffer.from('PING\r\n')]]),
          /boom/
        );
      });
    });
  });

  describe('stale data after socket error (#3209)', () => {
    it('should not forward data events emitted on the old socket after an error', async () => {
      const server = net.createServer();
      server.on('connection', conn => conn.on('error', () => {}));
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as net.AddressInfo;

      const original = net.createConnection;
      const captured: { socket?: net.Socket } = {};
      const target = net as unknown as { createConnection: unknown };
      target.createConnection = (...args: unknown[]) => {
        const s = (original as unknown as (...a: unknown[]) => net.Socket).apply(net, args);
        captured.socket = s;
        return s;
      };

      try {
        const socket = createSocket({ host: '127.0.0.1', port, reconnectStrategy: false });
        await socket.connect();

        const underlying = captured.socket!;
        assert.ok(underlying, 'captured underlying socket');

        const staleData: Buffer[] = [];
        socket.on('data', data => staleData.push(data));

        // Simulate a socket error — triggers #onSocketError which removes the
        // 'data' listener from the old socket before destroying it
        underlying.emit('error', new Error('connection reset'));

        // Simulate buffered data arriving after the error (the race this fix targets)
        underlying.emit('data', Buffer.from('+STALE\r\n'));

        assert.equal(staleData.length, 0, 'stale data after socket error must not be forwarded');
      } finally {
        target.createConnection = original;
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    });
  });

  describe('keepAliveInitialDelay default', () => {
    function captureConnectOptions() {
      const original = net.createConnection;
      const captured: { options?: net.TcpNetConnectOpts } = {};
      const target = net as unknown as { createConnection: unknown };
      target.createConnection = (...args: unknown[]) => {
        captured.options = args[0] as net.TcpNetConnectOpts;
        return (original as unknown as (...a: unknown[]) => net.Socket).apply(net, args);
      };
      return {
        captured,
        restore() {
          target.createConnection = original;
        }
      };
    }

    async function withCapturedConnect(
      socketOptions: Partial<RedisSocketOptions>,
      fn: (options: net.TcpNetConnectOpts) => void
    ) {
      const server = net.createServer();
      server.on('connection', conn => conn.on('error', () => { /* ignore */ }));
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as net.AddressInfo;

      const capture = captureConnectOptions();
      try {
        const socket = createSocket({
          host: '127.0.0.1',
          port,
          reconnectStrategy: false,
          ...socketOptions
        });
        await socket.connect();
        try {
          assert.ok(capture.captured.options, 'captured connect options');
          fn(capture.captured.options!);
        } finally {
          socket.destroy();
        }
      } finally {
        capture.restore();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    }

    it('passes keepAliveInitialDelay: 30000 to net.createConnection by default', async () => {
      await withCapturedConnect({}, options => {
        // @ts-expect-error - @types/node omits keepAliveInitialDelay
        assert.equal(options.keepAliveInitialDelay, 30000);
      });
    });

    it('forwards a user-supplied keepAliveInitialDelay verbatim', async () => {
      await withCapturedConnect({ keepAliveInitialDelay: 1234 }, options => {
        // @ts-expect-error - @types/node omits keepAliveInitialDelay
        assert.equal(options.keepAliveInitialDelay, 1234);
      });
    });
  });

  describe('socketTimeout', () => {
    const timeout = 200;
    testUtils.testWithClient(
      'should timeout with positive socketTimeout values',
      async client => {
        // Attach a permanent error listener before connecting so the timeout
        // event can never surface as an uncaught error — neither during the
        // handshake nor in the idle window afterwards. `reconnectStrategy:
        // false` makes the run deterministic and causes the client to emit
        // `error` twice, so a permanent listener (not `once`) is required.
        client.on('error', () => {
          // keep a permanent listener for any later error emission
        });
        const firstError = once(client, 'error') as Promise<[Error]>;

        try {
          await client.connect();
          assert.equal(client.isReady, true, 'client.isReady');
          assert.equal(client.isOpen, true, 'client.isOpen');

          const [err] = await firstError;
          assert.equal(
            err.message,
            `Socket timeout timeout. Expecting data, but didn't receive any in ${timeout}ms.`
          );
          assert.equal(client.isReady, false, 'client.isReady');
          // `reconnectStrategy: false` closes the client synchronously after
          // emitting the error.
          assert.equal(client.isOpen, false, 'client.isOpen');
        } finally {
          if (client.isOpen) client.destroy();
        }
      },
      {
        ...GLOBAL.SERVERS.OPEN,
        disableClientSetup: true,
        clientOptions: {
          socket: {
            socketTimeout: timeout,
            reconnectStrategy: false
          }
        }
      }
    );

    testUtils.testWithClient(
      'should not timeout with undefined socketTimeout',
      async client => {

        assert.equal(client.isReady, true, 'client.isReady');
        assert.equal(client.isOpen, true, 'client.isOpen');

        client.on('error', _err => {
          assert.fail('Should not have timed out or errored in any way');
        });
        await setTimeout(100);
      },
      {
        ...GLOBAL.SERVERS.OPEN,
        clientOptions: {
          socket: {
            socketTimeout: undefined
          }
        }
      }
    );
  });

  describe('draining close() when socket drops', () => {
    async function startMockServer(onCommand: (socket: net.Socket, raw: string) => void) {
      const serverSockets = new Set<net.Socket>();
      const server = net.createServer(socket => {
        serverSockets.add(socket);
        socket.on('close', () => serverSockets.delete(socket));
        socket.on('data', chunk => {
          const text = chunk.toString('utf8');
          if (/PING|QUIT/i.test(text)) {
            onCommand(socket, text);
            return;
          }
          socket.write('+OK\r\n');
        });
      });

      const port = await new Promise<number>((resolve, reject) => {
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
          resolve((server.address() as net.AddressInfo).port);
        });
      });

      return {
        port,
        close: () => new Promise<void>(resolve => {
          for (const s of serverSockets) s.destroy();
          server.close(() => resolve());
        })
      };
    }

    it('settles close() and rejects in-flight command on clean peer FIN while draining', async function () {
      this.timeout(5000);

      let pingSocket: net.Socket | undefined;
      const server = await startMockServer(socket => {
        pingSocket = socket;
      });

      const client = RedisClient.create({
        socket: { host: '127.0.0.1', port: server.port },
        disableClientInfo: true,
        RESP: 2
      });
      const errors: Error[] = [];
      let endCount = 0;
      client.on('error', err => errors.push(err));
      client.on('end', () => endCount++);

      try {
        await client.connect();

        const pendingPing = client.ping();
        // Wait until the server actually receives the PING before closing
        while (!pingSocket) {
          await setTimeout(10);
        }

        const closePromise = client.close();
        // Peer sends FIN cleanly while close() is draining
        pingSocket.end();

        await assert.rejects(pendingPing, SocketClosedUnexpectedlyError);
        await closePromise;

        assert.equal(endCount, 1, 'end event must fire exactly once');
        assert.ok(errors.some(e => e instanceof SocketClosedUnexpectedlyError));
      } finally {
        client.destroy();
        await server.close();
      }
    });

    it('settles close() and rejects in-flight command on peer RST while draining', async function () {
      this.timeout(5000);

      let pingSocket: net.Socket | undefined;
      const server = await startMockServer(socket => {
        pingSocket = socket;
      });

      const client = RedisClient.create({
        socket: { host: '127.0.0.1', port: server.port },
        disableClientInfo: true,
        RESP: 2
      });
      const errors: Error[] = [];
      let endCount = 0;
      client.on('error', err => errors.push(err));
      client.on('end', () => endCount++);

      try {
        await client.connect();

        const pendingPing = client.ping();
        while (!pingSocket) {
          await setTimeout(10);
        }

        const closePromise = client.close();
        // Peer sends TCP RST while close() is draining
        pingSocket.resetAndDestroy();

        await assert.rejects(pendingPing);
        await closePromise;

        assert.equal(endCount, 1, 'end event must fire exactly once');
        assert.ok(errors.length >= 1, 'socket error must be emitted');
      } finally {
        client.destroy();
        await server.close();
      }
    });

    it('emits end exactly once when close() drains normally', async function () {
      this.timeout(5000);

      let pingSocket: net.Socket | undefined;
      const server = await startMockServer(socket => {
        pingSocket = socket;
      });

      const client = RedisClient.create({
        socket: { host: '127.0.0.1', port: server.port },
        disableClientInfo: true,
        RESP: 2
      });
      let endCount = 0;
      client.on('error', () => {});
      client.on('end', () => endCount++);

      try {
        await client.connect();

        const pendingPing = client.ping();
        while (!pingSocket) {
          await setTimeout(10);
        }

        const closePromise = client.close();
        pingSocket.write('+PONG\r\n');

        assert.equal(await pendingPing, 'PONG');
        await closePromise;
        // Let any asynchronous close event flush to verify no duplicate 'end'
        await setTimeout(30);

        assert.equal(endCount, 1, 'end event must fire exactly once on normal drain');
      } finally {
        client.destroy();
        await server.close();
      }
    });

    it('emits end only once when socket.signal aborts and destroy() is called in the same turn', async function () {
      this.timeout(5000);

      const server = await startMockServer(socket => {
        socket.write('+PONG\r\n');
      });

      const controller = new AbortController();
      const client = RedisClient.create({
        socket: { host: '127.0.0.1', port: server.port, signal: controller.signal },
        disableClientInfo: true,
        RESP: 2
      });
      let endCount = 0;
      client.on('error', () => {});
      client.on('end', () => endCount++);

      try {
        await client.connect();

        // Abort queues a socket error while destroy() immediately clears #socket and emits 'end'
        controller.abort();
        client.destroy();

        await setTimeout(50);
        assert.equal(endCount, 1, 'queued socket error after destroySocket() must not emit a duplicate end');
      } finally {
        client.destroy();
        await server.close();
      }
    });

    it('rejects quit() when the server closes the connection before replying', async function () {
      this.timeout(5000);

      const server = await startMockServer((socket, text) => {
        if (/QUIT/i.test(text)) {
          socket.end();
        }
      });

      const client = RedisClient.create({
        socket: { host: '127.0.0.1', port: server.port },
        disableClientInfo: true,
        RESP: 2
      });
      const errors: Error[] = [];
      let endCount = 0;
      client.on('error', err => errors.push(err));
      client.on('end', () => endCount++);

      try {
        await client.connect();

        await assert.rejects(client.quit(), SocketClosedUnexpectedlyError);
        await setTimeout(30);

        assert.equal(endCount, 1, 'end event must fire exactly once');
        assert.ok(errors.some(e => e instanceof SocketClosedUnexpectedlyError));
      } finally {
        client.destroy();
        await server.close();
      }
    });

    it('settles draining close() and rejects in-flight command when a reply cannot be decoded', async function () {
      this.timeout(5000);

      let pingSocket: net.Socket | undefined;
      const server = await startMockServer(socket => {
        pingSocket = socket;
      });

      const client = RedisClient.create({
        socket: { host: '127.0.0.1', port: server.port },
        disableClientInfo: true,
        RESP: 2
      });
      const errors: Error[] = [];
      let endCount = 0;
      client.on('error', err => errors.push(err));
      client.on('end', () => endCount++);

      try {
        await client.connect();

        const pendingPing = client.ping();
        while (!pingSocket) {
          await setTimeout(10);
        }

        const closePromise = client.close();
        // Send an undecodable RESP prefix so the decoder fails the connection while draining
        pingSocket.write('?invalid-resp\r\n');

        await assert.rejects(pendingPing);
        await closePromise;
        await setTimeout(30);

        assert.equal(endCount, 1, 'end event must fire exactly once');
        assert.ok(errors.length >= 1, 'decoder error must be emitted');
      } finally {
        client.destroy();
        await server.close();
      }
    });
  });
});
