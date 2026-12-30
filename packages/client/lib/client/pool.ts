import { NON_STICKY_COMMANDS } from '../commands';
import { Command, CommandSignature, RedisArgument, RedisFunction, RedisFunctions, RedisModules, RedisScript, RedisScripts, RespVersions, TypeMapping } from '../RESP/types';
import RedisClient, { RedisClientType, RedisClientOptions, WithModules, WithFunctions, WithScripts } from '.';
import { WrapperSafeEmitter } from '../wrapper-safe-emitter';
import { performance } from 'node:perf_hooks';
import { DoublyLinkedNode, DoublyLinkedList, SinglyLinkedList } from './linked-list';
import { ClientClosedError, TimeoutError } from '../errors';
import { attachConfig, functionArgumentsPrefix, getTransformReply, scriptArgumentsPrefix } from '../commander';
import { CommandOptions, pickBatchOptions } from './commands-queue';
import RedisClientMultiCommand, { RedisClientMultiCommandType } from './multi-command';
import { BasicPooledClientSideCache, ClientSideCacheConfig, PooledClientSideCacheProvider } from './cache';
import { BasicCommandParser } from './parser';
import SingleEntryCache from '../single-entry-cache';
import { MULTI_MODE, MultiMode } from '../multi-command';
import { publish, CHANNELS } from './tracing';
import { ClientIdentity, ClientRole, generateClientId } from './identity';
import { FieldsetRegistry } from '../himport/registry';

export interface RedisPoolOptions {
  /**
   * The minimum number of clients to keep in the pool (>= 1).
   */
  minimum: number;
  /**
   * The maximum number of clients to keep in the pool (>= {@link RedisPoolOptions.minimum} >= 1).
   */
  maximum: number;
  /**
   * The maximum time a task can wait for a client to become available (>= 0).
   */
  acquireTimeout: number;
  /**
   * The delay in milliseconds before a cleanup operation is performed on idle clients.
   *
   * After this delay, the pool will check if there are too many idle clients and destroy
   * excess ones to maintain optimal pool size.
   */
  cleanupDelay: number;
  /**
   * Client Side Caching configuration for the pool.
   *
   * Enables Redis Servers and Clients to work together to cache results from commands
   * sent to a server. The server will notify the client when cached results are no longer valid.
   * In pooled mode, the cache is shared across all clients in the pool.
   *
   * Note: Client Side Caching is only supported with RESP3.
   *
   * @example Anonymous cache configuration
   * ```
   * const client = createClientPool({RESP: 3}, {
   *   clientSideCache: {
   *     ttl: 0,
   *     maxEntries: 0,
   *     evictPolicy: "LRU"
   *   },
   *   minimum: 5
   * });
   * ```
   *
   * @example Using a controllable cache
   * ```
   * const cache = new BasicPooledClientSideCache({
   *   ttl: 0,
   *   maxEntries: 0,
   *   evictPolicy: "LRU"
   * });
   * const client = createClientPool({RESP: 3}, {
   *   clientSideCache: cache,
   *   minimum: 5
   * });
   * ```
   */
  clientSideCache?: PooledClientSideCacheProvider | ClientSideCacheConfig;
}

export type PoolTask<
  M extends RedisModules,
  F extends RedisFunctions,
  S extends RedisScripts,
  RESP extends RespVersions,
  TYPE_MAPPING extends TypeMapping,
  T = unknown
> = (client: RedisClientType<M, F, S, RESP, TYPE_MAPPING>) => T;

// Pool uses NON_STICKY_COMMANDS to exclude commands that require session affinity (like HOTKEYS)
type PoolWithCommands<
  RESP extends RespVersions,
  TYPE_MAPPING extends TypeMapping
> = {
  [P in keyof typeof NON_STICKY_COMMANDS]: CommandSignature<(typeof NON_STICKY_COMMANDS)[P], RESP, TYPE_MAPPING>;
};

export type RedisClientPoolType<
  M extends RedisModules = {},
  F extends RedisFunctions = {},
  S extends RedisScripts = {},
  RESP extends RespVersions = 3,
  TYPE_MAPPING extends TypeMapping = {}
> = (
  RedisClientPool<M, F, S, RESP, TYPE_MAPPING> &
  PoolWithCommands<RESP, TYPE_MAPPING> &
  WithModules<M, RESP, TYPE_MAPPING> &
  WithFunctions<F, RESP, TYPE_MAPPING> &
  WithScripts<S, RESP, TYPE_MAPPING>
);

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- variance markers for pool generics
type ProxyPool = RedisClientPoolType<any, any, any, any, any>;

type NamespaceProxyPool = { _self: ProxyPool };

export class RedisClientPool<
  M extends RedisModules = {},
  F extends RedisFunctions = {},
  S extends RedisScripts = {},
  RESP extends RespVersions = 3,
  TYPE_MAPPING extends TypeMapping = {}
> extends WrapperSafeEmitter {
  static #createCommand(command: Command, resp: RespVersions) {
    const transformReply = getTransformReply(command, resp);

    return async function (this: ProxyPool, ...args: Array<unknown>) {
      const parser = new BasicCommandParser(this._self._keyPrefix);
      command.parseCommand(parser, ...args);

      return this.execute(client => client._executeCommand(command, parser, this._commandOptions, transformReply))
    };
  }

  static #createModuleCommand(command: Command, resp: RespVersions) {
    const transformReply = getTransformReply(command, resp);

    return async function (this: NamespaceProxyPool, ...args: Array<unknown>) {
      const parser = new BasicCommandParser(this._self._keyPrefix);
      command.parseCommand(parser, ...args);

      return this._self.execute(client => client._executeCommand(command, parser, this._self._commandOptions, transformReply))
    };
  }

  static #createFunctionCommand(name: string, fn: RedisFunction, resp: RespVersions) {
    const prefix = functionArgumentsPrefix(name, fn);
    const transformReply = getTransformReply(fn, resp);

    return async function (this: NamespaceProxyPool, ...args: Array<unknown>) {
      const parser = new BasicCommandParser(this._self._keyPrefix);
      parser.push(...prefix);
      fn.parseCommand(parser, ...args);

      return this._self.execute(client => client._executeCommand(fn, parser, this._self._commandOptions, transformReply))    };
  }

  static #createScriptCommand(script: RedisScript, resp: RespVersions) {
    const prefix = scriptArgumentsPrefix(script);
    const transformReply = getTransformReply(script, resp);

    return async function (this: ProxyPool, ...args: Array<unknown>) {
      const parser = new BasicCommandParser(this._self._keyPrefix);
      parser.pushVariadic(prefix);
      script.parseCommand(parser, ...args);

      return this.execute(client => client._executeScript(script, parser, this._commandOptions, transformReply))
    };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- generic cache, keys/values vary per call site
  static #SingleEntryCache = new SingleEntryCache<any, any>();

  static create<
    M extends RedisModules,
    F extends RedisFunctions,
    S extends RedisScripts,
    RESP extends RespVersions,
    TYPE_MAPPING extends TypeMapping = {}
  >(
    clientOptions?: Omit<RedisClientOptions<M, F, S, RESP, TYPE_MAPPING>, "clientSideCache">,
    options?: Partial<RedisPoolOptions>
  ) {

    let Pool = RedisClientPool.#SingleEntryCache.get(clientOptions);
    if(!Pool) {
      Pool = attachConfig({
        BaseClass: RedisClientPool,
        commands: NON_STICKY_COMMANDS,
        createCommand: RedisClientPool.#createCommand,
        createModuleCommand: RedisClientPool.#createModuleCommand,
        createFunctionCommand: RedisClientPool.#createFunctionCommand,
        createScriptCommand: RedisClientPool.#createScriptCommand,
        config: clientOptions
      });
      Pool.prototype.Multi = RedisClientMultiCommand.extend(clientOptions);
      RedisClientPool.#SingleEntryCache.set(clientOptions, Pool);
    }

    // returning a "proxy" to prevent the namespaces._self to leak between "proxies"
    return Object.create(
      new Pool(
        clientOptions,
        options
      )
    ) as RedisClientPoolType<M, F, S, RESP, TYPE_MAPPING>;
  }

  // TODO: defaults
  static #DEFAULTS = {
    minimum: 1,
    maximum: 100,
    acquireTimeout: 3000,
    cleanupDelay: 3000
  } satisfies RedisPoolOptions;

  readonly #clientFactory: () => RedisClientType<M, F, S, RESP, TYPE_MAPPING>;
  readonly #options: RedisPoolOptions;
  readonly #identity: ClientIdentity;

  readonly #idleClients = new SinglyLinkedList<RedisClientType<M, F, S, RESP, TYPE_MAPPING>>();

  /**
   * The number of idle clients.
   */
  get idleClients() {
    return this._self.#idleClients.length;
  }

  readonly #clientsInUse = new DoublyLinkedList<RedisClientType<M, F, S, RESP, TYPE_MAPPING>>();

  /**
   * The number of clients in use.
   */
  get clientsInUse() {
    return this._self.#clientsInUse.length;
  }

  /**
   * The total number of clients in the pool (including connecting, idle, and in use).
   */
  get totalClients() {
    return this._self.#idleClients.length + this._self.#clientsInUse.length;
  }

  // Doubly-linked so the acquire-timeout path can remove a queued task by node
  // alone. A singly-linked list forces the caller to supply the predecessor,
  // and the pool's only source for that was a `tail` snapshot captured when the
  // task was enqueued — stale by the time the timeout fires, which corrupted
  // the queue. `node.previous` is always live, so no predecessor is passed.
  readonly #tasksQueue = new DoublyLinkedList<{
    timeout: NodeJS.Timeout | undefined;
    resolve: (value: unknown) => unknown;
    reject: (reason?: unknown) => unknown;
    fn: PoolTask<M, F, S, RESP, TYPE_MAPPING>;
    waitStartTimestamp: number;
  }>();

  // in-use clients `_rejectQueued` flushed while not ready: their next return
  // must not take a waiting task into the offline queue just cleared
  readonly #abandoned = new WeakSet<RedisClientType<M, F, S, RESP, TYPE_MAPPING>>();

  // members whose reconnect strategy gave up: closed for good, so replaced instead of reused
  readonly #terminated = new WeakSet<RedisClientType<M, F, S, RESP, TYPE_MAPPING>>();

  // members destroy() tore down while in use: their nodes belong to the lists it reset
  readonly #destroyed = new WeakSet<RedisClientType<M, F, S, RESP, TYPE_MAPPING>>();

  /**
   * The number of tasks waiting for a client to become available.
   */
  get tasksQueueLength() {
    return this._self.#tasksQueue.length;
  }

  #isOpen = false;

  /**
   * Whether the pool is open (either connecting or connected).
   */
  get isOpen() {
    return this._self.#isOpen;
  }

  /**
   * Whether the pool is closing (*not* closed).
   */
  get isClosing() {
    return this._self.#closePromise !== undefined;
  }

  /**
   * Resolve function called when all in-flight tasks complete during close().
   * Used to signal that the pool has finished draining and clients can be closed.
   */
  #drainResolve?: () => void;

  /**
   * The in-flight close() promise, shared with any concurrent caller so they
   * observe the same outcome instead of an early, unconditional resolve.
   */
  #closePromise?: Promise<void>;

  /**
   * Bumped by destroy(). A close() started before it sees the change and leaves
   * the pool alone, so its cleanup cannot undo a connect() that followed.
   */
  #destroyCount = 0;

  #clientSideCache?: PooledClientSideCacheProvider;
  get clientSideCache() {
    return this._self.#clientSideCache;
  }

  /**
   * @internal
   * Returns the pool identity for tracking in metrics.
   */
  get identity(): ClientIdentity {
    return this._self.#identity;
  }

  /**
   * You are probably looking for {@link RedisClient.createPool `RedisClient.createPool`},
   * {@link RedisClientPool.fromClient `RedisClientPool.fromClient`},
   * or {@link RedisClientPool.fromOptions `RedisClientPool.fromOptions`}...
   */
  constructor(
    clientOptions?: RedisClientOptions<M, F, S, RESP, TYPE_MAPPING>,
    options?: Partial<RedisPoolOptions>
  ) {
    super();

    const socketOpts = clientOptions?.socket as { host?: string; port?: number } | undefined;
    
    this.#identity = {
      id: generateClientId(socketOpts?.host, socketOpts?.port, clientOptions?.database),
      role: ClientRole.POOL,
    };
    this.#options = {
      ...RedisClientPool.#DEFAULTS,
      ...options
    };
    this.#options.minimum ??= RedisClientPool.#DEFAULTS.minimum;
    this.#options.maximum ??= RedisClientPool.#DEFAULTS.maximum;
    this.#options.acquireTimeout ??= RedisClientPool.#DEFAULTS.acquireTimeout;
    this.#options.cleanupDelay ??= RedisClientPool.#DEFAULTS.cleanupDelay;
    if (options?.clientSideCache) {
      if (clientOptions === undefined) {
        clientOptions = {};
      }

      if (options.clientSideCache instanceof PooledClientSideCacheProvider) {
        this.#clientSideCache = clientOptions.clientSideCache = options.clientSideCache;
      } else {
        const cscConfig = options.clientSideCache;
        this.#clientSideCache = clientOptions.clientSideCache = new BasicPooledClientSideCache(cscConfig);
//        this.#clientSideCache = clientOptions.clientSideCache = new PooledNoRedirectClientSideCache(cscConfig);
      }
    }

    // One fieldset registry for the whole pool: a fieldset registered through any borrowed
    // connection must be transparently re-preparable on every other pooled connection.
    // Deliberately NOT inherited when the pool is created from an existing client
    // (createPool spreads the client's options, which never carry an instance).
    clientOptions = { ...clientOptions, himportRegistry: new FieldsetRegistry() };

    // Capture the key prefix for the pool's own parser construction, then strip it from
    // the pooled clients' options: the pool builds the (already prefixed) parser and hands
    // it to a pooled client, which never re-parses — so inner clients must not re-prefix.
    this._keyPrefix = clientOptions?.keyPrefix;
    if (clientOptions?.keyPrefix !== undefined) {
      clientOptions = { ...clientOptions, keyPrefix: undefined };
    }

    this.#clientFactory = RedisClient.factory(clientOptions).bind(undefined, clientOptions) as () => RedisClientType<M, F, S, RESP, TYPE_MAPPING>;
    this._commandOptions = clientOptions?.commandOptions as CommandOptions<TYPE_MAPPING> | undefined;
  }

  private _self = this;
  private _commandOptions?: CommandOptions<TYPE_MAPPING>;
  /**
   * The configured key prefix (see {@link RedisClientOptions.keyPrefix}), if any.
   * The pool builds the (prefixed) parser itself, so it is stripped from the options
   * handed to pooled clients to avoid double-prefixing.
   * @internal
   */
  _keyPrefix?: RedisArgument;

  withCommandOptions<
    OPTIONS extends CommandOptions<TYPE_MAPPING>,
    TYPE_MAPPING extends TypeMapping
  >(options: OPTIONS) {
    const proxy = Object.create(this._self);
    proxy._commandOptions = options;
    return proxy as RedisClientPoolType<
      M,
      F,
      S,
      RESP,
      TYPE_MAPPING extends TypeMapping ? TYPE_MAPPING : {}
    >;
  }

  // Plain (not `#`) method so it can be invoked on prototype-derived proxies
  // returned by `withCommandOptions(...)` — JS private (`#`) methods aren't
  // accessible through the prototype chain, which would force the helper to
  // be called via `this._self`, discarding any prior proxy overrides.
  private _commandOptionsProxy<
    K extends keyof CommandOptions,
    V extends CommandOptions[K]
  >(
    key: K,
    value: V
  ) {
    const proxy = Object.create(this._self);
    proxy._commandOptions = { ...this._commandOptions, [key]: value };
    return proxy as RedisClientPoolType<
      M,
      F,
      S,
      RESP,
      K extends 'typeMapping' ? V extends TypeMapping ? V : {} : TYPE_MAPPING
    >;
  }

  /**
   * Override the `typeMapping` command option
   */
  withTypeMapping<TYPE_MAPPING extends TypeMapping>(typeMapping: TYPE_MAPPING) {
    return this._commandOptionsProxy('typeMapping', typeMapping);
  }

  /**
   * Override the `abortSignal` command option
   */
  withAbortSignal(abortSignal: AbortSignal) {
    return this._commandOptionsProxy('abortSignal', abortSignal);
  }

  /**
   * Override the `asap` command option to `true`
   * TODO: remove?
   */
  asap() {
    return this._commandOptionsProxy('asap', true);
  }

  async connect() {
    if (this._self.#isOpen) return; // TODO: throw error?
    this._self.#isOpen = true;

    const promises = [];
    while (promises.length < this._self.#options.minimum) {
      promises.push(this._self.#create());
    }

    const destroyCount = this._self.#destroyCount;
    try {
      await Promise.all(promises);
    } catch (err) {
      // a destroy() since then already closed these members, and the pool may belong to a later connect()
      if (this._self.#destroyCount === destroyCount) this.destroy();
      throw err;
    }

    return this as unknown as RedisClientPoolType<M, F, S, RESP, TYPE_MAPPING>;
  }

  async #create(replacement = false) {
    const client = this._self.#clientFactory();
    client._setIdentity(ClientRole.POOL_MEMBER, this._self.#identity.id);
    client.on('error', (err: Error) => this.emit('error', err));
    client.on('terminated', () => this._self.#terminated.add(client));
    // Track the client as "in use" during connect so it counts toward capacity.
    // If we waited to add it until after connect, the pool would think it doesn't
    // exist yet and could spin up extra clients when multiple tasks queue up.
    const node = this._self.#clientsInUse.push(client);

    try {
      await client.connect();
    } catch (err) {
      // destroy() already reset the list this node was in, and dealt with the drain and the queued tasks
      if (this._self.#destroyed.has(client)) throw err;

      this._self.#clientsInUse.remove(node);
      // Closing or replacing with no client left: `#returnClient()`, the only other place that signals the
      // drain, will not run again, and nothing can pick up the queued tasks either
      if ((this._self.isClosing || replacement) && this._self.#clientsInUse.length === 0) {
        let task;
        while ((task = this._self.#tasksQueue.shift())) {
          clearTimeout(task.timeout);
          task.reject(err);
        }
        this._self.#drainResolve?.();
      }
      throw err;
    }

    this._self.#returnClient(node);
  }

  execute<T>(fn: PoolTask<M, F, S, RESP, TYPE_MAPPING, T>) {
    return new Promise<Awaited<T>>((resolve, reject) => {
      if (this._self.isClosing || !this._self.#isOpen) {
        return reject(new ClientClosedError());
      }

      const waitStartTimestamp = performance.now();
      const client = this._self.#idleClients.shift();
      if (client && this._self.#terminated.has(client)) {
        client.destroy();
        this.execute(fn).then(resolve, reject);
        return;
      }
      if (!client) {
        let timeout: NodeJS.Timeout | undefined;
        if (this._self.#options.acquireTimeout > 0) {
          timeout = setTimeout(
            () => {
              this._self.#tasksQueue.remove(task);
              reject(new TimeoutError(`Timeout waiting for a client after ${this._self.#options.acquireTimeout}ms`));
            },
            this._self.#options.acquireTimeout
          );
        }

        const task = this._self.#tasksQueue.push({
          timeout,
          // @ts-expect-error -- resolve generic variance
          resolve,
          reject,
          fn,
          waitStartTimestamp,
        });

        if (this.totalClients < this._self.#options.maximum) {
          // Fire-and-forget scale-up. If the connect fails, surface the real
          // error to the waiting task instead of letting the rejection go
          // unhandled and leaving the caller to hit `acquireTimeout` (or hang
          // forever when `acquireTimeout` is 0).
          //
          // Reject *this* task, not the queue head: with concurrent scale-ups a
          // sibling connect may still succeed and serve an earlier waiter, so
          // rejecting the head could fail a request that a connection is about
          // to satisfy. `remove()` is idempotent, so it is a no-op if the task
          // was already served or timed out; reject() then no-ops on the
          // already-settled promise.
          this._self.#create().catch(err => {
            this._self.#tasksQueue.remove(task);
            clearTimeout(timeout);
            reject(err);
          });
        }

        return;
      }

      const node = this._self.#clientsInUse.push(client);
      publish(CHANNELS.POOL_CONNECTION_WAIT, () => ({ clientId: client._clientId, waitStartTimestamp }));
      // @ts-expect-error -- resolve generic variance
      this._self.#executeTask(node, resolve, reject, fn);
    });
  }

  #executeTask(
    node: DoublyLinkedNode<RedisClientType<M, F, S, RESP, TYPE_MAPPING>>,
    resolve: <T>(value: T | PromiseLike<T>) => void,
    reject: (reason?: unknown) => void,
    fn: PoolTask<M, F, S, RESP, TYPE_MAPPING>
  ) {
    let result;
    try {
      result = fn(node.value);
    } catch (err) {
      // A synchronous throw from the user callback settles this task, not the
      // connection. Reject it and return the client, rather than letting the
      // throw escape — on the scale-up path it propagates out of #create() and
      // would otherwise be misread as a connect failure by execute()'s .catch.
      reject(err);
      this.#returnClient(node);
      return;
    }
    if (result instanceof Promise) {
      result
      .then(resolve, reject)
      .finally(() => {
        this.#returnClient(node);
      })
    } else {
      resolve(result);
      this.#returnClient(node);
    }
  }

  #returnClient(node: DoublyLinkedNode<RedisClientType<M, F, S, RESP, TYPE_MAPPING>>) {
    // destroy() already closed this member and reset the lists its node was in, so it takes no task
    if (this.#destroyed.has(node.value)) return;

    if (this.#terminated.has(node.value)) {
      this.#clientsInUse.remove(node);
      node.value.destroy();
      if (this.#tasksQueue.length > 0) {
        this.#create(true).catch(() => {});
      } else if (this.isClosing && this.#clientsInUse.length === 0) {
        this.#drainResolve?.();
      }
      return;
    }

    const skip = this.#abandoned.delete(node.value) && !node.value.isReady;
    const task = skip ? undefined : this.#tasksQueue.shift();
    if (task) {
      clearTimeout(task.timeout);
      publish(CHANNELS.POOL_CONNECTION_WAIT, () => ({ clientId: node.value._clientId, waitStartTimestamp: task.waitStartTimestamp }));
      this.#executeTask(node, task.resolve, task.reject, task.fn);
      return;
    }

    this.#clientsInUse.remove(node);
    this.#idleClients.push(node.value);

    // If closing and all tasks are done, signal the drain is complete
    if (this.isClosing && this.#clientsInUse.length === 0) {
      this.#drainResolve?.();
      return;
    }

    this.#scheduleCleanup();
  }

  cleanupTimeout?: NodeJS.Timeout;

  #scheduleCleanup() {
    if (this.totalClients <= this.#options.minimum) return;

    clearTimeout(this.cleanupTimeout);
    this.cleanupTimeout = setTimeout(() => this.#cleanup(), this.#options.cleanupDelay);
  }

  #cleanup() {
    const toDestroy = Math.min(this.#idleClients.length, this.totalClients - this.#options.minimum);
    for (let i = 0; i < toDestroy; i++) {
      // TODO: shift vs pop
      const client = this.#idleClients.shift()!
      client.destroy();
    }
  }

  /**
   * @internal
   * Rejects commands that would otherwise run when the pool reconnects: unsent
   * commands on every client that is not ready and, when no client is ready,
   * the tasks waiting for one. Ready clients drain their queues on their own,
   * waiting tasks included.
   */
  _rejectQueued(error: Error) {
    for (const client of this._self.#clientsInUse) {
      if (client.isReady) continue;
      client._getQueue().flushAll(error);
      this._self.#abandoned.add(client);
    }
    for (const client of this._self.#idleClients) {
      if (!client.isReady) client._getQueue().flushAll(error);
    }
    const clients = [...this._self.#clientsInUse, ...this._self.#idleClients];
    if (clients.some(client => client.isReady)) return;

    let task;
    while ((task = this._self.#tasksQueue.shift())) {
      clearTimeout(task.timeout);
      task.reject(error);
    }
  }

  sendCommand(
    args: Array<RedisArgument>,
    options?: CommandOptions
  ) {
    const mergedOptions = { ...this._commandOptions, ...options };
    return this.execute(client => client.sendCommand(args, mergedOptions));
  }


  MULTI<isTyped extends MultiMode = MULTI_MODE['TYPED']>() {
    type Multi = new (...args: ConstructorParameters<typeof RedisClientMultiCommand>) => RedisClientMultiCommandType<isTyped, [], M, F, S, RESP, TYPE_MAPPING>;
    const batchOptions = pickBatchOptions(this._commandOptions);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- access to dynamic Multi class
    return new ((this as any).Multi as Multi)(
      (commands, selectedDB) => this.execute(client => client.withCommandOptions(batchOptions)._executeMulti(commands, selectedDB)),
      (commands, selectedDB) => this.execute(client => client.withCommandOptions(batchOptions)._executePipeline(commands, selectedDB)),
      this._commandOptions?.typeMapping,
      this._self._keyPrefix
    );
  }

  multi = this.MULTI;

  async close() {
    if (this._self.isClosing) return this._self.#closePromise; // TODO: throw err?
    if (!this._self.#isOpen) return; // TODO: throw err?

    clearTimeout(this._self.cleanupTimeout);
    const destroyCount = this._self.#destroyCount;
    this._self.#closePromise = Promise.resolve().then(() => this._self.#doClose(destroyCount));
    return this._self.#closePromise;
  }

  async #doClose(destroyCount: number) {
    // destroy() took over: the members are gone, and the lists belong to whatever connect() comes next
    const destroyed = () => this._self.#destroyCount !== destroyCount;
    try {
      // Wait for all in-flight and queued tasks to complete
      if (!destroyed() && this._self.#clientsInUse.length > 0) {
        await new Promise<void>(resolve => {
          this._self.#drainResolve = resolve;
        });
      }
      if (destroyed()) return;

      // Now all tasks are done, close all clients (which are now idle)
      const promises = [];
      for (const client of this._self.#idleClients) {
        if (this._self.#terminated.has(client)) {
          client.destroy();
          continue;
        }
        promises.push(client.close().catch(err => {
          try {
            // close() can reject before the socket is destroyed, for example
            // when disposing a credentials subscription throws.
            client.destroy();
          } catch {
            // Preserve the close error even if forced cleanup also fails.
          }
          throw err;
        }));
      }

      // A failed close must not let the pool finish closing while other clients
      // are still draining their pending commands.
      const results = await Promise.allSettled(promises);
      if (destroyed()) return;
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
      }
    } finally {
      if (!destroyed()) {
        try {
          // A throw here would replace a pending client close error, since a
          // throw inside `finally` overrides the exception already in flight.
          this._self.#clientSideCache?.onPoolClose();
        } catch {
          // Preserve the client close error even if cache cleanup also fails.
        }

        this._self.#idleClients.reset();
        this._self.#clientsInUse.reset();
        this._self.#drainResolve = undefined;
        this._self.#isOpen = false;
        this._self.#closePromise = undefined;
      }
    }
  }

  destroy() {
    this._self.#destroyCount++;
    const idleClients = [...this._self.#idleClients];
    const clientsInUse = [...this._self.#clientsInUse];
    for (const client of clientsInUse) {
      this._self.#destroyed.add(client);
    }
    this._self.#idleClients.reset();
    this._self.#clientsInUse.reset();
    // a close() waiting for the members destroy() closes has nothing left to drain
    this._self.#drainResolve?.();
    this._self.#drainResolve = undefined;
    this._self.#closePromise = undefined;

    // the destroyed members take no more tasks, so the ones still waiting fail as they would have on them
    let task;
    while ((task = this._self.#tasksQueue.shift())) {
      clearTimeout(task.timeout);
      task.reject(new ClientClosedError());
    }

    this._self.#isOpen = false;

    // last, so a member or a cache hook that throws cannot leave a close() waiting or the pool half reset;
    // the lists no longer track these members, so each teardown runs and the first error is rethrown
    let failed = false;
    let error: unknown;
    const teardowns = [
      ...idleClients.map(client => () => client.destroy()),
      ...clientsInUse.map(client => () => client.destroy()),
      () => this._self.#clientSideCache?.onPoolClose()
    ];
    for (const teardown of teardowns) {
      try {
        teardown();
      } catch (err) {
        if (!failed) {
          failed = true;
          error = err;
        }
      }
    }
    if (failed) throw error;
  }
}
