import { strict as assert } from 'node:assert';
import net from 'node:net';
import { stub } from 'sinon';
import RedisClient from '.';
import { ClientClosedError } from '../errors';

// What a MOVING handoff does to a client that QUIT is closing: writes are paused,
// so QUIT is still queued when the client moves to `moved`.
async function handOffUnderQuit(client: ReturnType<typeof RedisClient.create>, moved: net.Socket) {
  client._pause();
  const quit = client.quit();
  quit.catch(() => {});
  const opening = client._openHandoffConnection('localhost', 6379);
  moved.emit('connect');
  client._handoff(await opening).catch(() => {});
  await new Promise<void>(resolve => setImmediate(resolve));
}

describe('Client close', () => {
  it('still drains queued commands after the connection is ready', async () => {
    const transport = new net.Socket();
    const createConnection = stub(net, 'createConnection').returns(transport);
    stub(transport, 'write').returns(true);
    const client = RedisClient.create({ RESP: 2, disableClientInfo: true });

    try {
      const connecting = client.connect();
      transport.emit('connect');
      await connecting;
      const command = client.ping();
      let closed = false;
      const closing = client.close().then(() => { closed = true; });
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(closed, false);

      transport.emit('data', Buffer.from('+PONG\r\n'));
      assert.equal(await command, 'PONG');
      await closing;
      assert.equal(client.isOpen, false);
      assert.equal(client.isReady, false);
      assert.equal(transport.destroyed, true);
    } finally {
      client.destroy();
      transport.destroy();
      createConnection.restore();
    }
  });

  it('drains queued commands when closing before TCP connects', async () => {
    const transport = new net.Socket();
    const createConnection = stub(net, 'createConnection').returns(transport);
    const client = RedisClient.create({ RESP: 2, disableClientInfo: true, commandOptions: { timeout: undefined } });
    stub(transport, 'write').callsFake(() => {
      queueMicrotask(() => transport.emit('data', Buffer.from('+PONG\r\n')));
      return true;
    });

    try {
      const connecting = client.connect();
      const command = client.ping();
      const closing = client.close();
      transport.emit('connect');

      await connecting;
      assert.equal(await command, 'PONG');
      await closing;
      assert.equal(client.isOpen, false);
      assert.equal(client.isReady, false);
      assert.equal(transport.destroyed, true);
    } finally {
      client.destroy();
      transport.destroy();
      createConnection.restore();
    }
  });

  it('drains queued commands when closing from the reconnecting callback', async () => {
    const transport = new net.Socket();
    const replacement = new net.Socket();
    const createConnection = stub(net, 'createConnection').returns(replacement);
    createConnection.onFirstCall().returns(transport);
    stub(replacement, 'write').callsFake(() => {
      queueMicrotask(() => replacement.emit('data', Buffer.from('+PONG\r\n')));
      return true;
    });
    const client = RedisClient.create({
      RESP: 2,
      disableClientInfo: true,
      socket: { reconnectStrategy: 0 },
      commandOptions: { timeout: undefined }
    }).on('error', () => {});

    try {
      const connecting = client.connect();
      transport.emit('connect');
      await connecting;

      let command!: ReturnType<typeof client.ping>;
      let closing!: Promise<void>;
      client.once('reconnecting', () => {
        command = client.ping();
        closing = client.close();
      });
      transport.emit('error', new Error('Connection lost'));
      assert.equal(client.isReady, false);
      replacement.emit('connect');

      assert.equal(await command, 'PONG');
      await closing;
      assert.equal(client.isOpen, false);
      assert.equal(client.isReady, false);
      assert.equal(replacement.destroyed, true);
    } finally {
      client.destroy();
      transport.destroy();
      replacement.destroy();
      createConnection.restore();
    }
  });

  for (const shutdown of ['close', 'quit'] as const) {
    it(`settles ${shutdown}() and rejects queued commands when called while waiting to reconnect`, async () => {
      const transport = new net.Socket();
      const refused = new net.Socket();
      const createConnection = stub(net, 'createConnection').returns(refused);
      createConnection.onFirstCall().returns(transport);
      const client = RedisClient.create({
        RESP: 2,
        disableClientInfo: true,
        socket: { reconnectStrategy: 20 },
        commandOptions: { timeout: undefined }
      }).on('error', () => {});
      let ends = 0;
      client.on('end', () => ends++);

      try {
        const connecting = client.connect();
        transport.emit('connect');
        await connecting;

        transport.emit('error', new Error('Connection lost'));
        const connectionRefused = new Error('Connection refused');
        refused.emit('error', connectionRefused);
        await new Promise<void>(resolve => setImmediate(resolve));

        const command = assert.rejects(client.ping(), connectionRefused);
        const closing = client[shutdown]().catch(() => {});
        const settled = await Promise.race([
          Promise.all([command, closing]).then(() => true),
          new Promise<false>(resolve => setTimeout(resolve, 500, false))
        ]);

        assert.equal(settled, true, `${shutdown}() must settle`);
        assert.equal(createConnection.callCount, 2, 'a closing client must not retry');
        assert.equal(client.isOpen, false);
        assert.equal(ends, 1);
      } finally {
        client.destroy();
        transport.destroy();
        refused.destroy();
        createConnection.restore();
      }
    });
  }

  it('does not let a reconnect from before connect() end the new connection', async () => {
    const lost = new net.Socket();
    const refused = new net.Socket();
    const replacement = new net.Socket();
    let replyToPing!: () => void;
    const pingWritten = new Promise<void>(resolve => {
      stub(replacement, 'write').callsFake((() => {
        replyToPing = () => replacement.emit('data', Buffer.from('+PONG\r\n'));
        resolve();
        return true;
      }) as typeof replacement.write);
    });
    const createConnection = stub(net, 'createConnection').returns(replacement);
    createConnection.onFirstCall().returns(lost);
    createConnection.onSecondCall().returns(refused);
    const client = RedisClient.create({
      RESP: 2,
      disableClientInfo: true,
      socket: { reconnectStrategy: 20 },
      commandOptions: { timeout: undefined }
    }).on('error', () => {});

    try {
      const connecting = client.connect();
      lost.emit('connect');
      await connecting;

      lost.emit('error', new Error('Connection lost'));
      refused.emit('error', new Error('Connection refused'));
      await new Promise<void>(resolve => setImmediate(resolve));
      const command = client.ping();
      command.catch(() => {});
      const firstClose = client.close();

      const reconnecting = client.connect();
      replacement.emit('connect');
      await reconnecting;
      await pingWritten;
      const secondClose = client.close();

      await new Promise(resolve => setTimeout(resolve, 60));
      assert.equal(replacement.destroyed, false, 'the new connection must keep draining');
      replyToPing();
      assert.equal(await command, 'PONG');
      await Promise.all([firstClose, secondClose]);
    } finally {
      client.destroy();
      lost.destroy();
      refused.destroy();
      replacement.destroy();
      createConnection.restore();
    }
  });

  for (const shutdown of ['destroy', 'close'] as const) {
    it(`does not reconnect after ${shutdown} in the reconnecting callback`, async () => {
      const transport = new net.Socket();
      const replacement = new net.Socket();
      const createConnection = stub(net, 'createConnection').returns(replacement);
      createConnection.onFirstCall().returns(transport);
      const client = RedisClient.create({
        RESP: 2, disableClientInfo: true, socket: { reconnectStrategy: 0 }
      }).on('error', () => {});
      const events: string[] = [];
      for (const event of ['connect', 'ready']) {
        client.on(event, () => events.push(event));
      }

      try {
        const connecting = client.connect();
        transport.emit('connect');
        await connecting;

        events.length = 0;
        client.once('reconnecting', () => { client[shutdown](); });
        transport.emit('error', new Error('Connection lost'));
        replacement.emit('connect');
        await new Promise<void>(resolve => setImmediate(resolve));

        assert.equal(createConnection.callCount, 1, 'shutdown must prevent a new TCP connection');
        assert.equal(client.isOpen, false);
        assert.equal(client.isReady, false);
        assert.deepEqual(events, []);
      } finally {
        client.destroy();
        transport.destroy();
        replacement.destroy();
        createConnection.restore();
      }
    });
  }

  it('does not connect after closing with an empty queue while TCP connection is pending', async () => {
    const transport = new net.Socket();
    const createConnection = stub(net, 'createConnection').returns(transport);
    const client = RedisClient.create({ RESP: 2, disableClientInfo: true });
    const events: string[] = [];
    for (const event of ['connect', 'ready']) {
      client.on(event, () => events.push(event));
    }

    try {
      const connecting = assert.rejects(client.connect(), ClientClosedError);
      await client.close();
      transport.emit('connect');

      await connecting;
      assert.equal(client.isOpen, false);
      assert.equal(client.isReady, false);
      assert.equal(transport.destroyed, true);
      assert.deepEqual(events, []);
    } finally {
      client.destroy();
      transport.destroy();
      createConnection.restore();
    }
  });

  // An 'end' listener runs inside destroySocket(), before the close that ended
  // the socket settles. A close() made there must not take that close's place.
  for (const queued of [false, true]) {
    it(`settles both closes when an 'end' listener reconnects and closes again${queued ? ' with a command queued' : ''}`, async () => {
      const transport = new net.Socket();
      const replacement = new net.Socket();
      const createConnection = stub(net, 'createConnection').returns(replacement);
      createConnection.onFirstCall().returns(transport);
      stub(transport, 'write').returns(true);
      stub(replacement, 'write').returns(true);
      const client = RedisClient.create({
        RESP: 2, disableClientInfo: true, commandOptions: { timeout: undefined }
      }).on('error', () => {});
      const settled = (promise: Promise<unknown>) => {
        let done = false;
        promise.then(() => { done = true; }, () => { done = true; });
        return () => done;
      };

      try {
        const connecting = client.connect();
        transport.emit('connect');
        await connecting;

        let command: Promise<unknown> | undefined;
        let inner!: () => boolean;
        client.once('end', () => {
          const reconnecting = client.connect();
          replacement.emit('connect');
          reconnecting.catch(() => {});
          if (queued) command = client.ping();
          inner = settled(client.close());
        });
        const outer = settled(client.close());
        await new Promise<void>(resolve => setTimeout(resolve, 50));

        assert.equal(outer(), true, 'the outer close() must settle');
        if (queued) {
          assert.equal(inner(), false, 'the inner close() waits for its queued command');
          replacement.emit('data', Buffer.from('+PONG\r\n'));
          assert.equal(await command, 'PONG');
          await new Promise<void>(resolve => setImmediate(resolve));
        }
        assert.equal(inner(), true, 'the inner close() must settle');
      } finally {
        client.destroy();
        transport.destroy();
        replacement.destroy();
        createConnection.restore();
      }
    });
  }

  // A handoff moves the client to a new connection under a pending QUIT. If
  // destroy() ends the QUIT, its teardown must not reach a connection the
  // caller has since started.
  it('does not tear down a reconnect after destroy() ends a QUIT carried across a handoff', async () => {
    const transport = new net.Socket();
    const moved = new net.Socket();
    const fresh = new net.Socket();
    const createConnection = stub(net, 'createConnection').returns(fresh);
    createConnection.onFirstCall().returns(transport);
    createConnection.onSecondCall().returns(moved);
    for (const socket of [transport, moved, fresh]) stub(socket, 'write').returns(true);
    const client = RedisClient.create({
      RESP: 2, disableClientInfo: true, socket: { reconnectStrategy: false }
    }).on('error', () => {});

    try {
      const connecting = client.connect();
      transport.emit('connect');
      await connecting;

      await handOffUnderQuit(client, moved);

      client.destroy();
      const reconnecting = client.connect();
      fresh.emit('connect');
      await reconnecting;
      await new Promise<void>(resolve => setImmediate(resolve));

      assert.equal(client.isReady, true);
      assert.equal(fresh.destroyed, false);
    } finally {
      client.destroy();
      for (const socket of [transport, moved, fresh]) socket.destroy();
      createConnection.restore();
    }
  });

  // destroy() rejects a pending QUIT, but its cleanup runs a tick later. A
  // QUIT the caller has started on a new connection by then is still draining.
  it('keeps a newer QUIT draining when an older one destroy() ended finishes', async () => {
    const transport = new net.Socket();
    const fresh = new net.Socket();
    const createConnection = stub(net, 'createConnection').returns(fresh);
    createConnection.onFirstCall().returns(transport);
    for (const socket of [transport, fresh]) stub(socket, 'write').returns(true);
    const client = RedisClient.create({
      RESP: 2, disableClientInfo: true, socket: { reconnectStrategy: false }
    }).on('error', () => {});

    try {
      const connecting = client.connect();
      transport.emit('connect');
      await connecting;

      const first = client.quit();
      first.catch(() => {});
      await new Promise<void>(resolve => setImmediate(resolve));

      client.destroy();
      const reconnecting = client.connect();
      const second = client.quit();
      second.catch(() => {});
      fresh.emit('connect');
      await reconnecting;
      await new Promise<void>(resolve => setImmediate(resolve));

      assert.equal(client._isClosing, true, 'the second QUIT is still draining');
    } finally {
      client.destroy();
      for (const socket of [transport, fresh]) socket.destroy();
      createConnection.restore();
    }
  });

  // The server closing the connection under a carried QUIT ends that QUIT too,
  // and an 'end' listener may connect again before QUIT's cleanup runs.
  it('does not tear down a reconnect started when a carried QUIT\'s connection closes', async () => {
    const transport = new net.Socket();
    const moved = new net.Socket();
    const fresh = new net.Socket();
    const createConnection = stub(net, 'createConnection').returns(fresh);
    createConnection.onFirstCall().returns(transport);
    createConnection.onSecondCall().returns(moved);
    for (const socket of [transport, moved, fresh]) stub(socket, 'write').returns(true);
    const client = RedisClient.create({
      RESP: 2, disableClientInfo: true, socket: { reconnectStrategy: false }
    }).on('error', () => {});

    try {
      const connecting = client.connect();
      transport.emit('connect');
      await connecting;

      await handOffUnderQuit(client, moved);

      let reconnecting: Promise<unknown> | undefined;
      client.once('end', () => {
        reconnecting = client.connect();
        fresh.emit('connect');
      });
      // the server closes the connection without replying to QUIT
      moved.emit('close', false);
      await reconnecting;
      await new Promise<void>(resolve => setImmediate(resolve));

      assert.equal(client.isReady, true);
      assert.equal(fresh.destroyed, false);
    } finally {
      client.destroy();
      for (const socket of [transport, moved, fresh]) socket.destroy();
      createConnection.restore();
    }
  });

});
