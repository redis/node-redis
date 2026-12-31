import { EventEmitter, once } from 'node:events';
import net from 'node:net';
import tls from 'node:tls';
import { ConnectionTimeoutError, ClientClosedError, SocketClosedUnexpectedlyError, ReconnectStrategyError, SocketTimeoutError, SocketTimeoutDuringMaintenanceError } from '../errors';
import { setTimeout } from 'node:timers/promises';
import { RedisArgument } from '../RESP/types';
import { dbgMaintenance } from './enterprise-maintenance-manager';
import { publish, CHANNELS } from './tracing';
import { DEFAULT_KEEPALIVE_INITIAL_DELAY } from '../defaults';

type NetOptions = {
  tls?: false;
};

type ReconnectStrategyFunction = (retries: number, cause: Error) => false | Error | number;
type ReconnectStrategyResult = {
  retryIn: false | Error | number;
  error?: Error;
};

type RedisSocketOptionsCommon = {
  /**
   * Connection timeout (in milliseconds)
   */
  connectTimeout?: number;
  /**
   * When the socket closes unexpectedly (without calling `.close()`/`.destroy()`), the client uses `reconnectStrategy` to decide what to do. The following values are supported:
   * 1. `false` -> do not reconnect, close the client and flush the command queue.
   * 2. `number` -> wait for `X` milliseconds before reconnecting.
   * 3. `(retries: number, cause: Error) => false | number | Error` -> `number` is the same as configuring a `number` directly, `Error` is the same as `false`, but with a custom error.
   */
  reconnectStrategy?: false | number | ReconnectStrategyFunction;
  /**
   * The timeout (in milliseconds) after which the socket will be closed. `undefined` means no timeout.
   */
  socketTimeout?: number;
}

type RedisTcpOptions = RedisSocketOptionsCommon & NetOptions & Omit<
  net.TcpNetConnectOpts,
  'timeout' | 'onread' | 'readable' | 'writable' | 'port'
> & {
  port?: number;
};

type RedisTlsOptions = RedisSocketOptionsCommon & tls.ConnectionOptions & {
  tls: true;
}

type RedisIpcOptions = RedisSocketOptionsCommon & Omit<
  net.IpcNetConnectOpts,
  'timeout' | 'onread' | 'readable' | 'writable'
> & {
  tls: false;
}

export type RedisTcpSocketOptions = RedisTcpOptions | RedisTlsOptions;

export type RedisSocketOptions = RedisTcpSocketOptions | RedisIpcOptions;

export type RedisSocketInitiator = () => void | Promise<unknown>;

type SocketFactory = {
  create(): net.Socket | tls.TLSSocket;
  event: string;
};

/**
 * @internal
 * A connection to a new endpoint, opened for a maintenance handoff. It carries
 * no traffic until {@link RedisSocket.handoff} takes it over.
 */
export interface HandoffConnection {
  readonly isAlive: boolean;
  destroy(): void;
}

class PendingConnection implements HandoffConnection {
  #closed = false;
  readonly #onClose = () => { this.#closed = true; };
  // An error before the handoff only means this connection goes unused.
  readonly #onError = () => {};

  constructor(
    readonly socket: net.Socket | tls.TLSSocket,
    readonly factory: SocketFactory,
    readonly options: RedisSocketOptions,
    readonly startTime: number
  ) {
    socket.on('error', this.#onError).once('close', this.#onClose);
  }

  get isAlive() {
    return !this.#closed && !this.socket.destroyed && this.socket.writable;
  }

  release() {
    this.socket.off('error', this.#onError).off('close', this.#onClose);
    return this.socket;
  }

  destroy() {
    this.socket.destroy();
  }
}

// The listeners #attachSocket adds to a net socket.
const SOCKET_EVENTS = ['error', 'close', 'timeout', 'drain', 'data'] as const;

export default class RedisSocket extends EventEmitter {
  readonly #initiator;
  readonly #connectTimeout;
  readonly #reconnectStrategy;
  readonly #socketTimeout;
  readonly #clientId: string;

  // A handoff replaces both, so later reconnects go to the new endpoint.
  #options?: RedisSocketOptions;
  #socketFactory: SocketFactory;

  #maintenanceTimeout: number | undefined;

  #socket?: net.Socket | tls.TLSSocket;

  #isOpen = false;

  get isOpen() {
    return this.#isOpen;
  }

  #isReady = false;

  get isReady() {
    return this.#isReady;
  }

  #isSocketUnrefed = false;

  // #connect loops still running
  #connecting = 0;

  /**
   * @internal
   */
  get isConnecting() {
    return this.#connecting > 0;
  }

  #socketEpoch = 0;

  // Bumped on every teardown, so a pending connect attempt can tell it was torn down
  #teardownEpoch = 0;

  // Bumped by every connect(), so that an attempt left over from before it can tell
  // that the connection is not its own anymore.
  #connectEpoch = 0;

  get socketEpoch() {
    return this.#socketEpoch;
  }

  get host() {
    return this.#socket?.remoteAddress;
  }

  get port() {
    return this.#socket?.remotePort;
  }

  constructor(
    initiator: RedisSocketInitiator,
    clientId: string,
    options?: RedisSocketOptions,
  ) {
    super();

    this.#initiator = initiator;
    this.#connectTimeout = options?.connectTimeout ?? 5000;
    this.#reconnectStrategy = this.#createReconnectStrategy(options);
    this.#options = options;
    this.#socketFactory = this.#createSocketFactory(options);
    this.#socketTimeout = options?.socketTimeout;
    this.#clientId = clientId;
  }

  #createReconnectStrategy(options?: RedisSocketOptions): (retries: number, cause: Error) => ReconnectStrategyResult {
    const strategy = options?.reconnectStrategy;
    if (strategy === false || typeof strategy === 'number') {
      return () => ({ retryIn: strategy });
    }

    if (strategy) {
      return (retries, cause) => {
        try {
          const retryIn = strategy(retries, cause);
          if (retryIn !== false && !(retryIn instanceof Error) && typeof retryIn !== 'number') {
            throw new TypeError(`Reconnect strategy should return \`false | Error | number\`, got ${retryIn} instead`);
          }
          return { retryIn };
        } catch (err) {
          return {
            retryIn: this.defaultReconnectStrategy(retries, err),
            error: err as Error
          };
        }
      };
    }

    return (retries, cause) => ({ retryIn: this.defaultReconnectStrategy(retries, cause) });
  }

  #createSocketFactory(options?: RedisSocketOptions): SocketFactory {
    // TLS
    if (options?.tls === true) {
      const withDefaults: tls.ConnectionOptions = {
        ...options,
        port: options?.port ?? 6379,
        // https://nodejs.org/api/tls.html#tlsconnectoptions-callback "Any socket.connect() option not already listed"
        // @types/node is... incorrect...
        // @ts-expect-error - @types/node omits socket.connect noDelay.
        noDelay: options?.noDelay ?? true,
        // @ts-expect-error - @types/node omits socket.connect keepAlive.
        keepAlive: options?.keepAlive ?? true,
        // @ts-expect-error - @types/node omits socket.connect keepAliveInitialDelay.
        keepAliveInitialDelay: options?.keepAliveInitialDelay ?? DEFAULT_KEEPALIVE_INITIAL_DELAY,
        timeout: undefined,
        onread: undefined,
        readable: true,
        writable: true
      };
      return {
        create() {
          return tls.connect(withDefaults);
        },
        event: 'secureConnect'
      };
    }

    // IPC
    if (options && 'path' in options) {
      const withDefaults: net.IpcNetConnectOpts = {
        ...options,
        timeout: undefined,
        onread: undefined,
        readable: true,
        writable: true
      };
      return {
        create() {
          return net.createConnection(withDefaults);
        },
        event: 'connect'
      };
    }

    // TCP
    const withDefaults: net.TcpNetConnectOpts = {
      ...options,
      port: options?.port ?? 6379,
      noDelay: options?.noDelay ?? true,
      keepAlive: options?.keepAlive ?? true,
      keepAliveInitialDelay: options?.keepAliveInitialDelay ?? DEFAULT_KEEPALIVE_INITIAL_DELAY,
      timeout: undefined,
      onread: undefined,
      readable: true,
      writable: true
    };
    return {
      create() {
        return net.createConnection(withDefaults);
      },
      event: 'connect'
    };
  }

  /**
   * The single choke point where `reconnectStrategy` giving up (`false` or an
   * `Error`) is handled: closes the socket for good and emits `'terminated'`
   * so a caller reacting only to `'error'` — which also fires on every
   * *retried* disconnect — can tell "still retrying" apart from "reconnection
   * has permanently stopped, the client is unusable from here on".
   */
  #shouldReconnect(retries: number, cause: Error) {
    const { retryIn, error: strategyError } = this.#reconnectStrategy(retries, cause);
    if (retryIn === false) {
      this.#isOpen = false;
      this.emit('terminated', cause);
      this.#emitError(cause);
      return { retryIn: cause, strategyError };
    } else if (retryIn instanceof Error) {
      this.#isOpen = false;
      const terminatedBy = new ReconnectStrategyError(retryIn, cause);
      this.emit('terminated', terminatedBy);
      this.#emitError(cause);
      return { retryIn: terminatedBy, strategyError };
    }

    return { retryIn, strategyError };
  }

  #emitError(err: Error) {
    publish(CHANNELS.ERROR, () => ({
      error: err,
      origin: 'client',
      internal: false,
      clientId: this.#clientId
    }));
    this.emit('error', err);
  }

  async connect(): Promise<void> {
    if (this.#isOpen) {
      throw new Error('Socket already opened');
    }

    this.#isOpen = true;
    this.#connectEpoch++;
    return this.#connect();
  }

  // `handoff` is an already open connection for the first attempt to use.
  async #connect(retries = 0, handoff?: PendingConnection): Promise<void> {
    const teardownEpoch = this.#teardownEpoch;
    const connectEpoch = this.#connectEpoch;
    // Set when the attempt is already ended: by the reconnect strategy, or by a
    // failed socket (#onSocketError emits `end` for a closing client).
    let ended = false;
    const onEnded = () => { ended = true; };
    this.once('terminated', onEnded).once('end', onEnded);

    this.#connecting++;
    try {
      await this.#connectLoop(retries, handoff);
    } catch (err) {
      // A client that close() or QUIT is draining does not retry, so nothing would
      // settle the drain anymore: end it as #onSocketError does, unless something
      // else already did.
      if (
        !this.#isOpen &&
        !ended &&
        this.#teardownEpoch === teardownEpoch &&
        this.#connectEpoch === connectEpoch
      ) {
        this.#emitError(err as Error);
        this.destroySocket();
      }
      throw err;
    } finally {
      this.#connecting--;
      this.off('terminated', onEnded);
      this.off('end', onEnded);
    }
  }

  async #connectLoop(retries: number, handoff?: PendingConnection): Promise<void> {
    do {
      try {
        const connectStartTime = handoff?.startTime ?? performance.now();
        const teardownEpoch = this.#teardownEpoch;
        let socket: net.Socket | tls.TLSSocket;
        if (handoff) {
          socket = handoff.release();
          this.#attachSocket(socket);
          handoff = undefined;
        } else {
          socket = await this.#createSocket();
        }
        // destroySocket() cannot reach a pending socket, so drop it here. A close() that is
        // still draining has not torn down yet, so its socket may connect and drain.
        if (this.#teardownEpoch !== teardownEpoch) {
          socket.destroy();
          throw new ClientClosedError();
        }
        this.#socket = socket;
        this.emit('connect');

        try {
          await this.#initiateWhileSocketAlive(socket);

          // Check if socket was closed/destroyed during initiator execution
          if (!this.#socket || this.#socket.destroyed || !this.#socket.readable || !this.#socket.writable) {
            const error = new SocketClosedUnexpectedlyError();
            const { retryIn, strategyError } = this.#shouldReconnect(retries++, error);
            if (typeof retryIn !== 'number') { throw retryIn; }
            this.#emitError(error);
            if (strategyError) this.#emitError(strategyError);
            if (!this.#isOpen) throw new ClientClosedError();
            await setTimeout(retryIn);
            if (!this.#isOpen) throw new ClientClosedError();
            this.emit('reconnecting');
            continue;
          }
        } catch (err) {
          // #socket may already be undefined if the client was destroyed while
          // the initiator was suspended (destroySocket cleared it).
          this.#socket?.destroy();
          this.#socket = undefined;
          throw err;
        }
        this.#isReady = true;
        this.#socketEpoch++;
        publish(CHANNELS.CONNECTION_READY, () => ({
          clientId: this.#clientId,
          serverAddress: this.host,
          serverPort: this.port,
          createTimeMs: performance.now() - connectStartTime,
        }));
        this.emit('ready');
      } catch (err) {
        // The client was closed while connecting (e.g. destroy()/quit() raced
        // an async initiator). Abort the attempt without emitting error/
        // reconnecting or scheduling a retry — the shutdown is intentional.
        if (!this.#isOpen) throw err;

        const { retryIn, strategyError } = this.#shouldReconnect(retries++, err as Error);
        if (typeof retryIn !== 'number') {
          throw retryIn;
        }

        this.#emitError(err as Error);
        if (strategyError) this.#emitError(strategyError);
        if (!this.#isOpen) throw err;
        await setTimeout(retryIn);
        if (!this.#isOpen) throw err;
        this.emit('reconnecting');
      }
    } while (this.#isOpen && !this.#isReady);
  }

  /**
   * Awaits the initiator, rejecting as soon as the socket errors or closes.
   * If the socket dies while the initiator is suspended (e.g. on DNS
   * resolution or an async credentials provider), commands it enqueues
   * afterwards are never written nor flushed — without this guard `#connect`
   * would stay suspended forever without emitting a terminal event.
   */
  #initiateWhileSocketAlive(socket: net.Socket | tls.TLSSocket) {
    let onSocketDied!: (err?: unknown) => void;
    const socketDied = new Promise<never>((_, reject) => {
      onSocketDied = (err?: unknown) => {
        reject(err instanceof Error ? err : new SocketClosedUnexpectedlyError());
      };
      socket.once('error', onSocketDied);
      socket.once('close', onSocketDied);
    });

    // Defer into a microtask so a synchronous throw from the initiator becomes
    // a rejection routed through the race below, instead of escaping before the
    // socketDied listeners are registered and cleaned up (which would leak them
    // and surface the raced rejection as an unhandled rejection).
    const initiated = Promise.resolve().then(() => this.#initiator());
    // an abandoned initiator can still reject later (its stranded commands get
    // flushed on a subsequent failure) — the raced error already drove the retry
    initiated.catch(() => {});

    return Promise.race([initiated, socketDied]).finally(() => {
      socket.removeListener('error', onSocketDied);
      socket.removeListener('close', onSocketDied);
    });
  }

  setMaintenanceTimeout(ms?: number) {
    dbgMaintenance(`Set socket timeout to ${ms}`);
    if (this.#maintenanceTimeout === ms) {
      dbgMaintenance(`Socket already set maintenanceCommandTimeout to ${ms}, skipping`);
      return;
    };

    this.#maintenanceTimeout = ms;

    if(ms !== undefined) {
      this.#socket?.setTimeout(ms);
      publish(CHANNELS.CONNECTION_RELAXED_TIMEOUT, () => ({ clientId: this.#clientId, value: 1 }));
    } else {
      this.#socket?.setTimeout(this.#socketTimeout ?? 0);
      publish(CHANNELS.CONNECTION_RELAXED_TIMEOUT, () => ({ clientId: this.#clientId, value: -1 }));
    }
  }

  async #createSocket(): Promise<net.Socket | tls.TLSSocket> {
    const socket = await this.#openSocket(this.#socketFactory);
    this.#attachSocket(socket);
    return socket;
  }

  async #openSocket(factory: SocketFactory): Promise<net.Socket | tls.TLSSocket> {
    const socket = factory.create();

    let onTimeout;
    if (this.#connectTimeout !== undefined) {
      onTimeout = () => socket.destroy(new ConnectionTimeoutError());
      socket.once('timeout', onTimeout);
      socket.setTimeout(this.#connectTimeout);
    }

    if (this.#isSocketUnrefed) {
      socket.unref();
    }

    await once(socket, factory.event);

    if (onTimeout) {
      socket.removeListener('timeout', onTimeout);
    }

    return socket;
  }

  #attachSocket(socket: net.Socket | tls.TLSSocket) {
    if (this.#socketTimeout) {
      socket.once('timeout', () => {
        const error = this.#maintenanceTimeout
          ? new SocketTimeoutDuringMaintenanceError(this.#maintenanceTimeout)
          : new SocketTimeoutError(this.#socketTimeout!)
        socket.destroy(error);
      });
      socket.setTimeout(this.#maintenanceTimeout ?? this.#socketTimeout);
    }

    socket
      .once('error', err => this.#onSocketError(err))
      .once('close', hadError => {
        if (hadError || this.#socket !== socket) return;
        this.#onSocketError(new SocketClosedUnexpectedlyError());
      })
      .on('drain', () => this.emit('drain'))
      .on('data', data => this.emit('data', data));
  }

  /**
   * @internal
   * Opens a connection to `host:port` for {@link handoff}, with the same socket
   * options. It does not run the initiator.
   */
  async openHandoff(host: string, port: number): Promise<HandoffConnection> {
    const options = { ...this.#options, host, port } as RedisSocketOptions;
    const factory = this.#createSocketFactory(options);
    const startTime = performance.now();
    const socket = await this.#openSocket(factory);
    return new PendingConnection(socket, factory, options, startTime);
  }

  /**
   * @internal
   * Closes the current connection and reconnects on `connection`, as a reconnect
   * would: the initiator runs on it, then `ready` is emitted. Later reconnects go
   * to its endpoint. Resolves when the first attempt is ready and rejects when it
   * fails; the reconnect strategy then decides about more attempts.
   */
  handoff(connection: HandoffConnection): Promise<void> {
    if (!(connection instanceof PendingConnection)) {
      throw new TypeError('Not a connection from openHandoff()');
    }

    const wasReady = this.#isReady;
    const old = this.#socket;
    this.#isReady = false;
    this.#socket = undefined;
    if (old) {
      // Also drops Node's own listeners for these events; harmless, as it is
      // destroyed right away.
      for (const event of SOCKET_EVENTS) old.removeAllListeners(event);
      old.on('error', () => {});
      old.destroy();
      publish(CHANNELS.CONNECTION_CLOSED, () => ({ clientId: this.#clientId, reason: 'application_close', wasConnected: wasReady }));
    }

    this.#options = connection.options;
    this.#socketFactory = connection.factory;
    // ref()/unref() may have been called after the connection opened.
    if (this.#isSocketUnrefed) {
      connection.socket.unref();
    } else {
      connection.socket.ref();
    }

    return new Promise<void>((resolve, reject) => {
      const settle = (err?: Error) => {
        this.off('ready', onReady);
        this.off('error', onError);
        if (err) reject(err); else resolve();
      };
      const onReady = () => settle();
      const onError = (err: Error) => settle(err);
      this.once('ready', onReady).once('error', onError);

      this.#connect(0, connection).catch(settle);
    });
  }

  #onSocketError(err: Error): void {
    const wasReady = this.#isReady;
    this.#isReady = false;
    const socket = this.#socket;
    this.#socket = undefined;
    socket?.removeAllListeners('data');
    socket?.destroy();

    if (wasReady) {
      publish(CHANNELS.CONNECTION_CLOSED, () => ({ clientId: this.#clientId, reason: 'error', wasConnected: true }));
    }

    if (!this.#isOpen) {
      this.#emitError(err);
      if (socket) {
        this.emit('end');
      }
      return;
    }

    if (!wasReady) {
      return;
    }

    const { retryIn, strategyError } = this.#shouldReconnect(0, err);
    if (typeof retryIn !== 'number') return;

    this.#emitError(err);
    if (strategyError) this.#emitError(strategyError);
    if (!this.#isOpen) return;

    const teardownEpoch = this.#teardownEpoch;
    this.emit('reconnecting');
    if (this.#teardownEpoch !== teardownEpoch) return;
    this.#connect(1).catch(() => {
      // the error was already emitted, silently ignore it
    });
  }


  write(iterable: Iterable<ReadonlyArray<RedisArgument>>) {
    if (!this.#socket || !this.#socket.writable) return;

    this.#socket.cork();
    try {
      for (const args of iterable) {
        for (const toWrite of args) {
          this.#socket.write(toWrite);
        }

        if (this.#socket.writableNeedDrain) break;
      }
    } catch (err) {
      // net.Socket.write can throw synchronously on a half-closed socket
      // (writeAfterFIN -> EPIPE) before the 'close' event fires. The pending
      // command has already been moved to #waitingForReply by the queue's
      // generator, so the close handler will reject it on reconnect.
      if (!err || (err as NodeJS.ErrnoException).code !== 'EPIPE') {
        throw err;
      }
    } finally {
      this.#socket.uncork();
    }
  }

  async quit<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.#isOpen) {
      throw new ClientClosedError();
    }

    this.#isOpen = false;
    const reply = await fn();
    this.destroySocket();
    return reply;
  }

  close() {
    if (!this.#isOpen) {
      throw new ClientClosedError();
    }

    this.#isOpen = false;
  }

  destroy() {
    // Idempotent: return instead of throwing when there is nothing left to tear down.
    // A terminal connect failure (reconnectStrategy gave up) leaves #isOpen === false, and
    // the owning client still needs to dispose itself (unregister metrics, dispose
    // credentials) — throwing here would abort that cleanup. Returning also means a
    // repeated destroy() won't re-run destroySocket() and republish CONNECTION_CLOSED /
    // re-emit 'end'. But a graceful close() also leaves #isOpen === false while keeping the
    // socket alive to drain, so key the guard on the socket too: while one remains, destroy()
    // must still force-terminate it (e.g. when a caller escalates close() to destroy()).
    if (!this.#isOpen && !this.#socket) return;

    this.#isOpen = false;
    this.destroySocket();
  }

  destroySocket() {
    this.#teardownEpoch++;
    const wasReady = this.#isReady;
    this.#isReady = false;

    if (this.#socket) {
      this.#socket.destroy();
      this.#socket = undefined;
    }

    publish(CHANNELS.CONNECTION_CLOSED, () => ({ clientId: this.#clientId, reason: 'application_close', wasConnected: wasReady }));
    this.emit('end');
  }

  /**
   * Destroys the current connection with `err`, which then goes through the
   * same error and reconnect handling as a socket error.
   */
  failConnection(err: Error) {
    this.#socket?.destroy(err);
  }

  ref() {
    this.#isSocketUnrefed = false;
    this.#socket?.ref();
  }

  unref() {
    this.#isSocketUnrefed = true;
    this.#socket?.unref();
  }

  defaultReconnectStrategy(retries: number, cause: unknown) {
    // By default, do not reconnect on socket timeout.
    if (cause instanceof SocketTimeoutError) {
      return false;
    }

    // Generate a random jitter between 0 – 200 ms:
    const jitter = Math.floor(Math.random() * 200);
    // Delay is an exponential back off, (times^2) * 50 ms, with a maximum value of 2000 ms:
    const delay = Math.min(Math.pow(2, retries) * 50, 2000);

    return delay + jitter;
  }
}
