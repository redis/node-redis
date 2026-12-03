import { RedisClientOptions, RedisClientType, ScanIteratorOptions, WithFunctions, WithModules, WithScripts } from '../client';
import { CommandOptions, pickBatchOptions } from '../client/commands-queue';
import { Command, CommandArguments, CommanderConfig, CommandSignature, TypeMapping, RedisArgument, RedisFunction, RedisFunctions, RedisModules, RedisScript, RedisScripts, ReplyUnion, RespVersions } from '../RESP/types';
import { NON_STICKY_COMMANDS } from '../commands';
import { WrapperSafeEmitter } from '../wrapper-safe-emitter';
import { attachConfig, functionArgumentsPrefix, getTransformReply, scriptArgumentsPrefix } from '../commander';
import RedisClusterSlots, { NodeAddressMap, ShardNode } from './cluster-slots';
import RedisClusterMultiCommand, { RedisClusterMultiCommandType } from './multi-command';
import { MULTI_MODE, MultiMode } from '../multi-command';
import { PubSubListener, PubSubListeners } from '../client/pub-sub';
import { ErrorReply, MaxCommandRedirectionsError, ScanIteratorInterruptedError } from '../errors';
import { ScanOptions, ScanCommonOptions } from '../commands/SCAN';
import { RedisTcpSocketOptions } from '../client/socket';
import { ClientSideCacheConfig, PooledClientSideCacheProvider } from '../client/cache';
import { BasicCommandParser, CommandParser } from '../client/parser';
import { ASKING_CMD } from '../commands/ASKING';
import SingleEntryCache from '../single-entry-cache'
import { publish, CHANNELS } from '../client/tracing';
import { ClientIdentity, ClientRole, generateClusterClientId } from '../client/identity';
import { DEFAULT_COMMAND_TIMEOUT } from '../defaults';
import { FieldsetRegistry } from '../himport/registry';
import { defaultCommandMetadata, defaultCommandPolicies, isReplicaSafe, PolicyResolver, REQUEST_POLICIES_WITH_DEFAULTS, RESPONSE_POLICIES_WITH_DEFAULTS, type CommandMetadata } from '../command-metadata';
import { REQUEST_ROUTERS, RESPONSE_REDUCERS, NUMERIC_AGG_POLICIES, remapAggregateReply } from './request-response-policies/dispatch';
import calculateSlot from '../utils/calculate-slot';
import { finalizeFtCursor } from './request-response-policies/ft-cursor';
import { finalizeScanCursor } from './request-response-policies/scan-cursor';

export type ClusterTopologyRefreshOnReconnectionAttemptStrategy =
  false |
  number |
  ((firstReconnectionAt: number) => false | number | undefined);

type WithCommands<
  RESP extends RespVersions,
  TYPE_MAPPING extends TypeMapping
> = {
  [P in keyof typeof NON_STICKY_COMMANDS]: CommandSignature<(typeof NON_STICKY_COMMANDS)[P], RESP, TYPE_MAPPING>;
};

interface ClusterCommander<
  M extends RedisModules,
  F extends RedisFunctions,
  S extends RedisScripts,
  RESP extends RespVersions,
  TYPE_MAPPING extends TypeMapping,
  // POLICIES extends CommandPolicies
> extends CommanderConfig<M, F, S, RESP> {
  commandOptions?: ClusterCommandOptions<TYPE_MAPPING/*, POLICIES*/>;
  /**
   * Prefix prepended to every key sent to Redis (ioredis-compatible `keyPrefix`).
   *
   * Applied by the cluster client itself; the slot of each command is computed from the
   * prefixed key, so routing stays correct. It is intentionally a cluster-level option
   * (not a per-node `rootNodes`/`defaults` option) so it is applied exactly once.
   *
   * Matches ioredis semantics: only keys *sent* to Redis are prefixed. Keys *returned*
   * by Redis are NOT un-prefixed, `MATCH` patterns are NOT auto-prefixed, and Pub/Sub
   * channels are NOT prefixed.
   */
  keyPrefix?: RedisArgument;
}

export type RedisClusterClientOptions = Omit<
  RedisClientOptions<RedisModules, RedisFunctions, RedisScripts, RespVersions, TypeMapping, RedisTcpSocketOptions>,
  keyof ClusterCommander<RedisModules, RedisFunctions, RedisScripts, RespVersions, TypeMapping/*, CommandPolicies*/>
>;

export interface RedisClusterOptions<
  M extends RedisModules = RedisModules,
  F extends RedisFunctions = RedisFunctions,
  S extends RedisScripts = RedisScripts,
  RESP extends RespVersions = 3,
  TYPE_MAPPING extends TypeMapping = TypeMapping,
  // POLICIES extends CommandPolicies = CommandPolicies
> extends ClusterCommander<M, F, S, RESP, TYPE_MAPPING/*, POLICIES*/> {
  /**
   * Should contain details for some of the cluster nodes that the client will use to discover
   * the "cluster topology". We recommend including details for at least 3 nodes here.
   *
   * Note: this configuration is only used for the connections that discover the topology — it is
   * not inherited by the connections made to the discovered nodes. Settings that should apply to
   * every connection (e.g. credentials, TLS) must be specified via `defaults`.
   */
  rootNodes: Array<RedisClusterClientOptions>;
  /**
   * Default values used for every client in the cluster. Use this to specify global values,
   * for example: ACL credentials, timeouts, TLS configuration etc.
   *
   * The connections to the discovered cluster nodes are created from these defaults (plus the
   * discovered host and port) — they do not inherit any other settings from `rootNodes`.
   */
  defaults?: Partial<RedisClusterClientOptions>;
  /**
   * When `true`, `.connect()` will only discover the cluster topology, without actually connecting to all the nodes.
   * Useful for short-term or PubSub-only connections.
   */
  minimizeConnections?: boolean;
  /**
   * When `true`, distribute load by executing readonly commands (such as `GET`, `GEOSEARCH`, etc.) across all cluster nodes. When `false`, only use master nodes.
   */
  // TODO: replicas only mode?
  useReplicas?: boolean;
  /**
   * The maximum number of times a command will be redirected due to `MOVED` or `ASK` errors.
   */
  maxCommandRedirections?: number;
  /**
   * The number of milliseconds after a node's first reconnection attempt
   * before background cluster topology refreshes are triggered. A node that
   * never connected counts too, so the slots of a node that is down from the
   * start can move once a failover promotes a replica. Omitted or `undefined`
   * uses the default delay of `5000`.
   * Use `false` or `0` to disable reconnect-triggered topology refreshes. A function can
   * return the delay dynamically, or `false`/`undefined`/`0` to skip the refresh attempt.
   * Concurrent refreshes are de-duplicated.
   */
  topologyRefreshOnReconnectionAttemptStrategy?: ClusterTopologyRefreshOnReconnectionAttemptStrategy;
  /**
   * Mapping between the addresses in the cluster (see `CLUSTER SHARDS`) and the addresses the client should connect to
   * Useful when the cluster is running on another network
   */
  nodeAddressMap?: NodeAddressMap;
  /**
   * Client Side Caching configuration for the cluster.
   *
   * Enables Redis Servers and Clients to work together to cache results from commands
   * sent to a server. The server will notify the client when cached results are no longer valid.
   * In cluster mode, the cache is shared across all clients in the cluster.
   *
   * Note: Client Side Caching is only supported with RESP3.
   *
   * @example Anonymous cache configuration
   * ```
   * const cluster = createCluster({
   *   rootNodes: [{ url: 'redis://10.0.0.1:30001' }],
   *   clientSideCache: {
   *     ttl: 0,
   *     maxEntries: 0,
   *     evictPolicy: "LRU"
   *   }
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
   * const cluster = createCluster({
   *   rootNodes: [{ url: 'redis://10.0.0.1:30001' }],
   *   clientSideCache: cache
   * });
   * ```
   */
  clientSideCache?: PooledClientSideCacheProvider | ClientSideCacheConfig;
  /**
   * @internal
   * Shared HIMPORT fieldset registry for the whole cluster. When omitted the cluster's
   * `RedisClusterSlots` owns a fresh one; `duplicate()` injects the parent's so the duplicate
   * SHARES the parent's registrations (matching the standalone `duplicate()` guarantee).
   * Not a user-facing option.
   */
  himportRegistry?: FieldsetRegistry;
}

export type RedisClusterType<
  M extends RedisModules = {},
  F extends RedisFunctions = {},
  S extends RedisScripts = {},
  RESP extends RespVersions = 3,
  TYPE_MAPPING extends TypeMapping = {},
  // POLICIES extends CommandPolicies = {}
> = (
  RedisCluster<M, F, S, RESP, TYPE_MAPPING/*, POLICIES*/> &
  WithCommands<RESP, TYPE_MAPPING> &
  WithModules<M, RESP, TYPE_MAPPING> &
  WithFunctions<F, RESP, TYPE_MAPPING> &
  WithScripts<S, RESP, TYPE_MAPPING>
);

export type ClusterCommandOptions<
  TYPE_MAPPING extends TypeMapping = TypeMapping
  // POLICIES extends CommandPolicies = CommandPolicies
> = CommandOptions<TYPE_MAPPING>;

type ProxyCluster = RedisCluster<RedisModules, RedisFunctions, RedisScripts, RespVersions, TypeMapping>;

type NamespaceProxyCluster = { _self: ProxyCluster };

export default class RedisCluster<
  M extends RedisModules,
  F extends RedisFunctions,
  S extends RedisScripts,
  RESP extends RespVersions,
  TYPE_MAPPING extends TypeMapping,
  // POLICIES extends CommandPolicies
> extends WrapperSafeEmitter {
  static #createCommand(command: Command, resp: RespVersions) {
    const transformReply = getTransformReply(command, resp);

    return async function (this: ProxyCluster, ...args: Array<unknown>) {
      const parser = new BasicCommandParser(this._self._keyPrefix);
      command.parseCommand(parser, ...args);

      return this._self._executeWithPolicies(
        parser,
        this._forceMaster ? false : command.IS_READ_ONLY,
        this._commandOptions,
        p => (client, opts) => client._executeCommand(command, p, opts, transformReply)
      );
    };
  }

  static #createModuleCommand(command: Command, resp: RespVersions) {
    const transformReply = getTransformReply(command, resp);

    return async function (this: NamespaceProxyCluster, ...args: Array<unknown>) {
      const parser = new BasicCommandParser(this._self._keyPrefix);
      command.parseCommand(parser, ...args);

      return this._self._executeWithPolicies(
        parser,
        command.IS_READ_ONLY,
        this._self._commandOptions,
        p => (client, opts) => client._executeCommand(command, p, opts, transformReply)
      );
    };
  }

  static #createFunctionCommand(name: string, fn: RedisFunction, resp: RespVersions) {
    const prefix = functionArgumentsPrefix(name, fn);
    const transformReply = getTransformReply(fn, resp);

    return async function (this: NamespaceProxyCluster, ...args: Array<unknown>) {
      const parser = new BasicCommandParser(this._self._keyPrefix);
      parser.push(...prefix);
      fn.parseCommand(parser, ...args);

      return this._self._executeWithPolicies(
        parser,
        fn.IS_READ_ONLY,
        this._self._commandOptions,
        p => (client, opts) => client._executeCommand(fn, p, opts, transformReply)
      );
    };
  }

  static #createScriptCommand(script: RedisScript, resp: RespVersions) {
    const prefix = scriptArgumentsPrefix(script);
    const transformReply = getTransformReply(script, resp);

    return async function (this: ProxyCluster, ...args: Array<unknown>) {
      const parser = new BasicCommandParser(this._self._keyPrefix);
      parser.push(...prefix);
      script.parseCommand(parser, ...args);

      return this._self._executeWithPolicies(
        parser,
        script.IS_READ_ONLY,
        this._commandOptions,
        p => (client, opts) => client._executeScript(script, p, opts, transformReply)
      );
    };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- cache stores dynamically generated cluster subclasses
  static #SingleEntryCache = new SingleEntryCache<any, any>();

  static factory<
    M extends RedisModules = {},
    F extends RedisFunctions = {},
    S extends RedisScripts = {},
    RESP extends RespVersions = 3,
    TYPE_MAPPING extends TypeMapping = {},
    // POLICIES extends CommandPolicies = {}
  >(config?: ClusterCommander<M, F, S, RESP, TYPE_MAPPING/*, POLICIES*/>) {

    let Cluster = RedisCluster.#SingleEntryCache.get(config);
    if (!Cluster) {
      Cluster = attachConfig({
        BaseClass: RedisCluster,
        commands: NON_STICKY_COMMANDS,
        createCommand: RedisCluster.#createCommand,
        createModuleCommand: RedisCluster.#createModuleCommand,
        createFunctionCommand: RedisCluster.#createFunctionCommand,
        createScriptCommand: RedisCluster.#createScriptCommand,
        config
      });

      Cluster.prototype.Multi = RedisClusterMultiCommand.extend(config);
      RedisCluster.#SingleEntryCache.set(config, Cluster);
    }

    return (options?: Omit<RedisClusterOptions, keyof Exclude<typeof config, undefined>>) => {
      // returning a "proxy" to prevent the namespaces._self to leak between "proxies"
      return Object.create(new Cluster(options)) as RedisClusterType<M, F, S, RESP, TYPE_MAPPING/*, POLICIES*/>;
    };
  }

  /**
   * Creates a new Redis Cluster client.
   *
   * Note: `rootNodes` is only used to discover the cluster topology; its configuration is not
   * inherited by the connections made to the discovered nodes. Any setting that should apply to
   * every connection in the cluster (e.g. credentials, TLS) must be specified via `defaults`:
   *
   * @example
   * ```javascript
   * createCluster({
   *   rootNodes: [{ url: 'rediss://external-host.io:30001' }],
   *   defaults: {
   *     password: 'password',
   *     socket: { tls: true }
   *   }
   * });
   * ```
   */
  static create<
    M extends RedisModules = {},
    F extends RedisFunctions = {},
    S extends RedisScripts = {},
    RESP extends RespVersions = 3,
    TYPE_MAPPING extends TypeMapping = {},
    // POLICIES extends CommandPolicies = {}
  >(options?: RedisClusterOptions<M, F, S, RESP, TYPE_MAPPING/*, POLICIES*/>) {
    return RedisCluster.factory(options)(options);
  }

  readonly _options: RedisClusterOptions<M, F, S, RESP, TYPE_MAPPING/*, POLICIES*/>;

  readonly _slots: RedisClusterSlots<M, F, S, RESP, TYPE_MAPPING>;

  readonly #identity: ClientIdentity;

  private _self = this;
  private _forceMaster = false;
  private _commandOptions?: ClusterCommandOptions<TYPE_MAPPING/*, POLICIES*/>;
  private _policyResolver: PolicyResolver;

  /**
   * An array of the cluster slots, each slot contain its `master` and `replicas`.
   * Use with {@link RedisCluster.prototype.nodeClient} to get the client for a specific node (master or replica).
   */
  get slots() {
    return this._self._slots.slots;
  }

  get clientSideCache() {
    return this._self._slots.clientSideCache;
  }

  /**
   * The configured key prefix (see {@link RedisClusterOptions.keyPrefix}), if any.
   * @internal
   */
  get _keyPrefix(): RedisArgument | undefined {
    return this._self._options.keyPrefix;
  }

  /**
   * An array of the cluster masters.
   * Use with {@link RedisCluster.prototype.nodeClient} to get the client for a specific master node.
   */
  get masters() {
    return this._self._slots.masters;
  }

  /**
   * An array of the cluster replicas.
   * Use with {@link RedisCluster.prototype.nodeClient} to get the client for a specific replica node.
   */
  get replicas() {
    return this._self._slots.replicas;
  }

  /**
   * A map form a node address (`<host>:<port>`) to its shard, each shard contain its `master` and `replicas`.
   * Use with {@link RedisCluster.prototype.nodeClient} to get the client for a specific node (master or replica).
   */
  get nodeByAddress() {
    return this._self._slots.nodeByAddress;
  }

  /**
   * The current pub/sub node.
   */
  get pubSubNode() {
    return this._self._slots.pubSubNode;
  }

  get isOpen() {
    return this._self._slots.isOpen;
  }

  get isReady() {
    return this._self._slots.isReady;
  }

  /**
   * @internal
   * Returns the cluster identity for tracking in metrics.
   */
  get identity(): ClientIdentity {
    return this._self.#identity;
  }

  constructor(options: RedisClusterOptions<M, F, S, RESP, TYPE_MAPPING/*, POLICIES*/>) {
    super();

    this.#identity = {
      id: generateClusterClientId(options.rootNodes),
      role: ClientRole.CLUSTER
    };
    this._options = options;
    // The resubscribe hook is a callback, not a listener on this emitter: a
    // caller's `removeAllListeners()` must not stop pub/sub from following its slots.
    this._slots = new RedisClusterSlots(
      options,
      this.emit.bind(this),
      this.#identity.id,
      listeners => {
        this.resubscribeAllPubSubListeners(listeners).catch(err => this.emit('error', err));
      }
    );

    this._commandOptions = { timeout: DEFAULT_COMMAND_TIMEOUT, ...options?.commandOptions };

    // Shared process-wide resolver over the static metadata table. Kept as an
    // instance field so a future per-connection dynamic resolver can replace it.
    this._policyResolver = defaultCommandMetadata;
  }

  duplicate<
    _M extends RedisModules = M,
    _F extends RedisFunctions = F,
    _S extends RedisScripts = S,
    _RESP extends RespVersions = RESP,
    _TYPE_MAPPING extends TypeMapping = TYPE_MAPPING
  >(overrides?: Partial<RedisClusterOptions<_M, _F, _S, _RESP, _TYPE_MAPPING>>) {
    return new (Object.getPrototypeOf(this).constructor)({
      ...this._self._options,
      // Inject the live registry explicitly (the options spread only carries it if the user
      // passed one) — a duplicate SHARES the parent's HIMPORT registrations.
      himportRegistry: this._self._slots.himportRegistry,
      commandOptions: this._commandOptions,
      ...overrides
    }) as RedisClusterType<_M, _F, _S, _RESP, _TYPE_MAPPING>;
  }

  async connect() {
    await this._self._slots.connect();
    return this as unknown as RedisClusterType<M, F, S, RESP, TYPE_MAPPING>;
  }

  withCommandOptions<
    OPTIONS extends ClusterCommandOptions<TYPE_MAPPING/*, CommandPolicies*/>,
    TYPE_MAPPING extends TypeMapping,
    // POLICIES extends CommandPolicies
  >(options: OPTIONS) {
    const proxy = Object.create(this);
    proxy._commandOptions = options;
    return proxy as RedisClusterType<
      M,
      F,
      S,
      RESP,
      TYPE_MAPPING extends TypeMapping ? TYPE_MAPPING : {}
      // POLICIES extends CommandPolicies ? POLICIES : {}
    >;
  }

  private _commandOptionsProxy<
    K extends keyof ClusterCommandOptions,
    V extends ClusterCommandOptions[K]
  >(
    key: K,
    value: V
  ) {
    const proxy = Object.create(this);
    proxy._commandOptions = { ...this._commandOptions, [key]: value };
    return proxy as RedisClusterType<
      M,
      F,
      S,
      RESP,
      K extends 'typeMapping' ? V extends TypeMapping ? V : {} : TYPE_MAPPING
      // K extends 'policies' ? V extends CommandPolicies ? V : {} : POLICIES
    >;
  }

  /**
   * Override the `typeMapping` command option
   */
  withTypeMapping<TYPE_MAPPING extends TypeMapping>(typeMapping: TYPE_MAPPING) {
    return this._commandOptionsProxy('typeMapping', typeMapping);
  }

  // /**
  //  * Override the `policies` command option
  //  * TODO
  //  */
  // withPolicies<POLICIES extends CommandPolicies> (policies: POLICIES) {
  //   return this._commandOptionsProxy('policies', policies);
  // }

  _handleAsk<T>(
    fn: (client: RedisClientType<M, F, S, RESP, TYPE_MAPPING>, opts?: ClusterCommandOptions) => Promise<T>
  ) {
    return async (client: RedisClientType<M, F, S, RESP, TYPE_MAPPING>, options?: ClusterCommandOptions) => {
      const chainId = Symbol("asking chain");
      const opts = options ? {...options} : {};
      opts.chainId = chainId;
      // Tell the HIMPORT hook it is on an ASK chain: a keyless PREPARE/DISCARD it pipelines
      // ahead of the SET would eat the one-shot ASKING flag, so the hook re-issues ASKING.
      opts.askRedirect = true;



      const ret = await Promise.all(
        [
          client.sendCommand([ASKING_CMD], {chainId: chainId}),
          fn(client, opts)
        ]
      );

      return ret[1];
    };
  }

  /**
   * Resolves the command's policies and executes it accordingly: the request
   * policy picks the target clients, each target runs through the core
   * `_execute` transport primitive, and the response policy aggregates the
   * replies. Call sites pass a `makeFn` factory that builds the per-client
   * execution closure (command, script, or raw `sendCommand`).
   */
  async _executeWithPolicies<T>(
    parser: CommandParser,
    isReadonly: boolean | undefined,
    options: ClusterCommandOptions | undefined,
    makeFn: (parser: CommandParser) => (client: RedisClientType<M, F, S, RESP, TYPE_MAPPING>, opts?: ClusterCommandOptions) => Promise<T>
  ): Promise<T> {
    const policyResult = this._policyResolver.resolvePolicy(parser.commandIdentifier);

    // Commands the resolver doesn't know — user-defined custom commands,
    // scripts/functions, modules absent from the policy table — have no
    // request/response policy and nothing to split or aggregate. Fall back to
    // the default key-routed path (single client by `firstKey`, sole reply
    // passed through) rather than failing. Scripts/functions are single-slot
    // by contract, so default-keyed is always correct for them. Known
    // multi_shard commands that can't be split still throw from the splitter.
    const policy: CommandMetadata = policyResult.ok
      ? policyResult.value
      : defaultCommandPolicies(parser.keys.length === 0);

    // Override-first: a defined `IS_READ_ONLY` (command definition, script, or
    // the raw `sendCommand` caller argument threaded in as `isReadonly`) wins;
    // otherwise the table's write/script_runner flags and keyed-ness decide
    // (see `isReplicaSafe`).
    const readonly = isReplicaSafe(policy, isReadonly);

    const requestPolicy = policy.request;
    const responsePolicy = policy.response;

    // Fast path: default-keyed request + response — the overwhelming majority
    // of traffic (every single-key command). Route by firstKey and pass the
    // sole reply through, skipping the plan/reducer/post-reply machinery,
    // which is a no-op for this shape (the hooks only concern
    // FT.AGGREGATE/FT.CURSOR/SCAN and the remap only numeric aggregates —
    // none of them default-keyed).
    if (
      requestPolicy === REQUEST_POLICIES_WITH_DEFAULTS.DEFAULT_KEYED &&
      responsePolicy === RESPONSE_POLICIES_WITH_DEFAULTS.DEFAULT_KEYED
    ) {
      return this._execute(parser, readonly, options, makeFn(parser));
    }

    // https://redis.io/docs/latest/develop/reference/command-tips
    const router = REQUEST_ROUTERS[requestPolicy];
    if (!router) {
      throw new Error(`Unknown request policy ${requestPolicy}`);
    }
    // Validated before any per-node promise is dispatched — throwing after
    // would orphan in-flight rejections (unhandled-rejection noise) and run
    // side effects for a reply that can never be reduced.
    const reducer = RESPONSE_REDUCERS[responsePolicy];
    if (!reducer) {
      throw new Error(`Unknown response policy ${responsePolicy}`);
    }
    // Routers are typed against the erased base cluster types (routing is
    // below the typed command surface); bridge this instantiation's slots in.
    const plan = await router(
      this._slots as unknown as Parameters<typeof router>[0],
      parser,
      readonly,
      policy.keySpecs
    );

    if (plan.length === 0) {
      throw new Error(`Request policy ${requestPolicy} produced no target nodes`);
    }

    // Numeric aggregation must see raw numbers: strip the caller's type
    // mapping from the per-node executions (a `NUMBER: String` mapping would
    // feed strings into the numeric reducers) and re-apply it to the
    // aggregated result below. Pass-through policies keep the mapping — their
    // replies reach the caller undisturbed.
    const numericAgg = NUMERIC_AGG_POLICIES.has(responsePolicy);
    const requestedMapping = options?.typeMapping;
    const execOptions = numericAgg && requestedMapping
      ? { ...options, typeMapping: undefined }
      : options;

    // Track the actually-serving client for single-target plans: after a
    // MOVED/ASK redirect the reply comes from a different node than
    // `plan[0].client`, and the post-reply hooks must bind cursors to the node
    // that really served. Multi-target hooks are no-ops, so nothing to track.
    const served: { client?: RedisClientType<M, F, S, RESP, TYPE_MAPPING> } = {};
    const responsePromises = plan.map(async entry => {
      const entryParser = entry.parser ?? parser;
      // Re-narrow the opaque routed client to this cluster's instantiation.
      // Fan-out entries carry a `getClient` thunk instead of a resolved client,
      // so each node's lazy connect runs in its own promise: a single failed
      // connect rejects only this entry (reducers such as one_succeeded still
      // see the reachable shards) rather than failing the whole route.
      const client = (entry.client ?? (entry.getClient ? await entry.getClient() : undefined)) as
        RedisClientType<M, F, S, RESP, TYPE_MAPPING> | undefined;
      return this._execute(
        entryParser, readonly, execOptions, makeFn(entryParser), client,
        plan.length === 1 ? served : undefined
      );
    });

    const positionHints = plan.map(entry => entry.groupIndices);
    let reply = await (reducer(responsePromises, parser, positionHints) as Promise<T>);
    if (numericAgg) {
      reply = remapAggregateReply(reply, requestedMapping);
    }

    // Attribute the reply to the node that actually served it (MOVED/ASK may
    // have redirected away from the plan's original target). The plan carries
    // the erased base client type (routing runs below the typed surface), so
    // widen this instantiation's client back at the boundary.
    const servedClient = served.client as unknown as typeof plan[0]['client'];
    const hookPlan = servedClient && servedClient !== plan[0].client
      ? [{ ...plan[0], client: servedClient }]
      : plan;

    // Sticky-cursor bookkeeping: FT.AGGREGATE/FT.CURSOR bind/rebind/evict the
    // serving node and swap the server cursor id in the reply for a
    // client-minted token (server ids are per-node and can collide across
    // shards). Command-name gated; best-effort — on failure the caller gets
    // the raw server cursor, which MISSes (with a clear error) on the next
    // READ/DEL instead of silently routing to the wrong node.
    try {
      reply = finalizeFtCursor(
        this._slots as unknown as Parameters<typeof finalizeFtCursor>[0],
        parser,
        hookPlan,
        reply
      ) as typeof reply;
    } catch { /* cursor finalization is best-effort */ }

    // Cluster-wide SCAN: advance the scan chain and swap the per-node server
    // cursor for the chain's virtual token. Command-name gated; best-effort —
    // on failure the caller gets the raw server cursor, which MISSes (with a
    // clear error) on the next call instead of silently iterating wrong.
    try {
      reply = finalizeScanCursor(
        this._slots as unknown as Parameters<typeof finalizeScanCursor>[0],
        parser,
        hookPlan,
        reply
      ) as typeof reply;
    } catch { /* scan finalization is best-effort */ }

    return reply;
  }

  /**
   * Core transport primitive: sends one command to one client — resolved by
   * the parser's first key unless `pinnedClient` is given — with MOVED/ASK
   * redirect handling. Policy-free; fan-out and aggregation live in
   * `_executeWithPolicies`.
   */
  async _execute<T>(
    parser: CommandParser,
    isReadonly: boolean | undefined,
    options: ClusterCommandOptions | undefined,
    fn: (client: RedisClientType<M, F, S, RESP, TYPE_MAPPING>, opts?: ClusterCommandOptions) => Promise<T>,
    pinnedClient?: RedisClientType<M, F, S, RESP, TYPE_MAPPING>,
    // When given, records the client that actually served the reply — after a
    // MOVED/ASK redirect that differs from the plan's original target, and the
    // post-reply hooks (sticky cursor bindings) must attribute to it.
    served?: { client?: RedisClientType<M, F, S, RESP, TYPE_MAPPING> }
  ): Promise<T> {
      const maxCommandRedirections = this._options.maxCommandRedirections ?? 16;

      // The slot number travels with every attempt (commands-queue
      // `slotNumber`): during an SMIGRATED maintenance event
      // `extractCommandsForSlots` relocates queued commands to the destination
      // node by this value. Pinned plans (default-keyed pins, multi_shard
      // sub-commands) derive it from the parser's first key; keyless fan-outs
      // carry none. The slot of a key never changes, so it is computed once
      // even though MOVED redirects re-resolve the client.
      let client: RedisClientType<M, F, S, RESP, TYPE_MAPPING>;
      let slotNumber: number | undefined;
      if (pinnedClient) {
        client = pinnedClient;
        slotNumber = parser.firstKey === undefined ? undefined : calculateSlot(parser.firstKey);
      } else {
        ({ client, slotNumber } = await this._slots.getClientAndSlotNumber(parser.firstKey, isReadonly));
      }

      let i = 0;

      let myFn = fn;

      while (true) {
        try {
          if (served) served.client = client;
          const opts: ClusterCommandOptions = { ...options, slotNumber };
          return await myFn(client, opts);
        } catch (_err) {
          const err = _err as Error;
          myFn = fn;

          if (!(err instanceof Error)) {
            throw err;
          }

          const isRedirect = err.message.startsWith('ASK') || err.message.startsWith('MOVED');

          if (++i > maxCommandRedirections) {
            publish(CHANNELS.ERROR, () => ({
              error: err,
              origin: 'cluster',
              internal: false,
              clientId: client._clientId,
              retryCount: i,
            }));

            if (isRedirect) {
              throw new MaxCommandRedirectionsError(err);
            }
            throw err;
          }

          if (err.message.startsWith('ASK')) {
            publish(CHANNELS.ERROR, () => ({
              error: err,
              origin: 'cluster',
              internal: true,
              clientId: client._clientId,
              retryCount: i,
            }));
            const address = err.message.substring(err.message.lastIndexOf(' ') + 1);
            let redirectTo = await this._slots.getMasterByAddress(address);
            if (!redirectTo) {
              await this._slots.rediscover(client);
              redirectTo = await this._slots.getMasterByAddress(address);
            }

            if (!redirectTo) {
              throw new Error(`Cannot find node ${address}`);
            }

            client = redirectTo;
            myFn = this._handleAsk(fn);
            continue;
          }

          if (err.message.startsWith('MOVED')) {
            publish(CHANNELS.ERROR, () => ({
              error: err,
              origin: 'cluster',
              internal: true,
              clientId: client._clientId,
              retryCount: i,
            }));
            await this._slots.rediscover(client);
            if (parser.firstKey === undefined) {
              // A keyless command (e.g. FT.AGGREGATE, which some servers route
              // by index name) went to a random node; another random node may
              // be wrong again, so follow the redirect to the node it names.
              const address = err.message.substring(err.message.lastIndexOf(' ') + 1);
              const redirectTo = await this._slots.getMasterByAddress(address);
              if (redirectTo) {
                client = redirectTo;
                continue;
              }
            }
            client = (await this._slots.getClientAndSlotNumber(parser.firstKey, isReadonly)).client;
            continue;
          }

          throw err;
        }
      }
  }

  async sendCommand<T = ReplyUnion>(
    firstKey: RedisArgument | undefined,
    isReadonly: boolean | undefined,
    args: CommandArguments,
    options?: ClusterCommandOptions,
    // defaultPolicies?: CommandPolicies
  ): Promise<T> {

    // Merge global options with local options
    const opts = {
      ...this._commandOptions,
      ...options
    }

    // `args` is the full command as sent on the wire (name at index 0), so it
    // becomes `redisArgs` verbatim — policy resolution reads the command name
    // and the multi_shard splitter's key-spec offsets line up. The caller's
    // `firstKey` is marked for routing without re-appending it.
    const parser = new BasicCommandParser();
    args.forEach(arg => parser.push(arg));
    if (firstKey !== undefined) parser.markRoutingKey(firstKey);

    // Raw path: no command object, so readonly-ness stays an explicit caller
    // argument and the reply is returned untransformed. The closure sends the
    // per-entry parser's args, so split multi_shard sub-commands each carry
    // their own slot's arguments (and the unsplit case sends `args` unchanged).
    return this._self._executeWithPolicies(
      parser,
      isReadonly,
      opts,
      p => (client, opts) => client.sendCommand(p.redisArgs as CommandArguments, opts)
    );
  }

  MULTI<isTyped extends MultiMode = MULTI_MODE['TYPED']>(routing?: RedisArgument) {
    type Multi = new (...args: ConstructorParameters<typeof RedisClusterMultiCommand>) => RedisClusterMultiCommandType<[], M, F, S, RESP, TYPE_MAPPING, isTyped>;
    const batchOptions = pickBatchOptions(this._commandOptions);
    return new (this as this & { Multi: Multi }).Multi(
      async (firstKey, isReadonly, commands) => {
        const parser = new BasicCommandParser();
        if (firstKey !== undefined) parser.markRoutingKey(firstKey);

        return this._self._execute(
          parser,
          isReadonly,
          undefined,
          (client, options) => client.withCommandOptions(batchOptions)._executeMulti(
            commands,
            undefined,
            options?.slotNumber,
            options?.chainId
          )
        );
      },
      async (firstKey, isReadonly, commands) => {
        const { client, slotNumber } = await this._self._slots.getClientAndSlotNumber(firstKey, isReadonly);
        try {
          return await client.withCommandOptions(batchOptions)._executePipeline(commands, undefined, slotNumber);
        } catch (err) {
          if (err instanceof ErrorReply && err.message.startsWith('MOVED')) {
            await this._self._slots.rediscover(client).catch(() => {});
          }
          throw err;
        }
      },
      routing,
      this._commandOptions?.typeMapping,
      this._self._keyPrefix
    );
  }

  multi = this.MULTI;

  /**
   * Async iterator over the keyspace of every master, issuing paged cluster-wide
   * `SCAN` calls and yielding one array of keys per page until the cursor returns
   * to `0`. The masters are scanned one after another (see `cluster.scan()`).
   *
   * @remarks
   * With a configured {@link RedisClusterOptions.keyPrefix}, the yielded keys are the
   * **already-prefixed** keys as stored on the server — replies are never un-prefixed.
   * Strip the prefix before passing them back into a key-prefixed command.
   *
   * Breaking out of the loop early frees the cluster-wide cursor right away.
   *
   * @throws {ScanIteratorInterruptedError} If the node serving the cursor left the
   *   cluster mid-scan. Restart the scan from `0`.
   */
  async* scanIterator(
    this: RedisClusterType<M, F, S, RESP, TYPE_MAPPING>,
    options?: ScanOptions & ScanIteratorOptions
  ) {
    let cursor = options?.cursor ?? '0';
    // Set once a reply carries a cursor of this iterator's own chain. Until
    // then `cursor` is the caller's (possibly another scan's), so leave it be.
    let ownsCursor = false;
    try {
      do {
        let reply;
        try {
          reply = await this.scan(cursor, options);
        } catch (err) {
          // The cursor is bound to one node; once that node is gone the scan
          // can't resume from it.
          const entry = this._self._slots.lookupScanCursor(cursor.toString());
          if (entry && !this._self._slots.nodeByAddress.has(entry.address)) {
            throw new ScanIteratorInterruptedError(
              err,
              'Scan iteration was interrupted because the cluster node serving the cursor left the cluster'
            );
          }
          throw err;
        }
        cursor = reply.cursor;
        ownsCursor = true;
        yield reply.keys;
        // Cursor may be a Buffer when a Blob String type mapping is in use;
        // compare by string value so iteration actually terminates.
      } while (cursor.toString() !== '0');
    } finally {
      // Free the cluster-wide cursor when the caller stops early (or on an
      // error) instead of leaving it to the idle sweep. No-op once done.
      if (ownsCursor) this._self._slots.evictScanCursor(cursor.toString());
    }
  }

  /**
   * A view of this cluster whose commands always run on the slot master, even
   * with `useReplicas`. Scan cursors are only valid on the node that issued
   * them, so the pages of a keyed `*SCAN` iteration must not be spread over
   * the master and its replicas.
   */
  _masterOnly(this: RedisClusterType<M, F, S, RESP, TYPE_MAPPING>) {
    const view: RedisClusterType<M, F, S, RESP, TYPE_MAPPING> = Object.create(this);
    view._forceMaster = true;
    return view;
  }

  async* hScanIterator(
    this: RedisClusterType<M, F, S, RESP, TYPE_MAPPING>,
    key: RedisArgument,
    options?: ScanCommonOptions & ScanIteratorOptions
  ) {
    const onMaster = this._masterOnly();
    let cursor = options?.cursor ?? '0';
    do {
      const reply = await onMaster.hScan(key, cursor, options);
      cursor = reply.cursor;
      yield reply.entries;
    } while (cursor.toString() !== '0');
  }

  async* hScanValuesIterator(
    this: RedisClusterType<M, F, S, RESP, TYPE_MAPPING>,
    key: RedisArgument,
    options?: ScanCommonOptions & ScanIteratorOptions
  ) {
    const onMaster = this._masterOnly();
    let cursor = options?.cursor ?? '0';
    do {
      const reply = await onMaster.hScan(key, cursor, options);
      cursor = reply.cursor;
      yield reply.entries.map(entry => entry.value);
    } while (cursor.toString() !== '0');
  }

  async* hScanNoValuesIterator(
    this: RedisClusterType<M, F, S, RESP, TYPE_MAPPING>,
    key: RedisArgument,
    options?: ScanCommonOptions & ScanIteratorOptions
  ) {
    const onMaster = this._masterOnly();
    let cursor = options?.cursor ?? '0';
    do {
      const reply = await onMaster.hScanNoValues(key, cursor, options);
      cursor = reply.cursor;
      yield reply.fields;
    } while (cursor.toString() !== '0');
  }

  async* sScanIterator(
    this: RedisClusterType<M, F, S, RESP, TYPE_MAPPING>,
    key: RedisArgument,
    options?: ScanCommonOptions & ScanIteratorOptions
  ) {
    const onMaster = this._masterOnly();
    let cursor = options?.cursor ?? '0';
    do {
      const reply = await onMaster.sScan(key, cursor, options);
      cursor = reply.cursor;
      yield reply.members;
    } while (cursor.toString() !== '0');
  }

  async* zScanIterator(
    this: RedisClusterType<M, F, S, RESP, TYPE_MAPPING>,
    key: RedisArgument,
    options?: ScanCommonOptions & ScanIteratorOptions
  ) {
    const onMaster = this._masterOnly();
    let cursor = options?.cursor ?? '0';
    do {
      const reply = await onMaster.zScan(key, cursor, options);
      cursor = reply.cursor;
      yield reply.members;
    } while (cursor.toString() !== '0');
  }

  async SUBSCRIBE<T extends boolean = false>(
    channels: string | Array<string>,
    listener: PubSubListener<T>,
    bufferMode?: T,
    /**
     * @internal `false` is used by the resubscribe that follows a failover,
     * a `MOVED` or a slot migration, which must not give up on a slow connect.
     */
    bounded = true
  ) {
    const client = await this._self._slots.getPubSubClient(bounded);
    await client.SUBSCRIBE(channels, listener, bufferMode);
    if (this._self._slots.pubSubNode && this._self._slots.pubSubNode.client !== client) {
      await this._self._slots.getPubSubClient(bounded);
    }
  }

  subscribe = this.SUBSCRIBE;

  async UNSUBSCRIBE<T extends boolean = false>(
    channels?: string | Array<string>,
    listener?: PubSubListener<boolean>,
    bufferMode?: T
  ) {
    return this._self._slots.executeUnsubscribeCommand(client =>
      client.UNSUBSCRIBE(channels, listener, bufferMode)
    );
  }

  unsubscribe = this.UNSUBSCRIBE;

  async PSUBSCRIBE<T extends boolean = false>(
    patterns: string | Array<string>,
    listener: PubSubListener<T>,
    bufferMode?: T,
    /**
     * @internal `false` is used by the resubscribe that follows a failover,
     * a `MOVED` or a slot migration, which must not give up on a slow connect.
     */
    bounded = true
  ) {
    const client = await this._self._slots.getPubSubClient(bounded);
    await client.PSUBSCRIBE(patterns, listener, bufferMode);
    if (this._self._slots.pubSubNode && this._self._slots.pubSubNode.client !== client) {
      await this._self._slots.getPubSubClient(bounded);
    }
  }

  pSubscribe = this.PSUBSCRIBE;

  async PUNSUBSCRIBE<T extends boolean = false>(
    patterns?: string | Array<string>,
    listener?: PubSubListener<T>,
    bufferMode?: T
  ) {
    return this._self._slots.executeUnsubscribeCommand(client =>
      client.PUNSUBSCRIBE(patterns, listener, bufferMode)
    );
  }

  pUnsubscribe = this.PUNSUBSCRIBE;

  async SSUBSCRIBE<T extends boolean = false>(
    channels: string | Array<string>,
    listener: PubSubListener<T>,
    bufferMode?: T,
    /**
     * @internal `false` is used by the resubscribe that follows a failover,
     * a `MOVED` or a slot migration, which must not give up on a slow connect.
     */
    bounded = true
  ) {
    const maxCommandRedirections = this._self._options.maxCommandRedirections ?? 16,
      firstChannel = Array.isArray(channels) ? channels[0] : channels;
    let client = await this._self._slots.getShardedPubSubClient(firstChannel, bounded);
    for (let i = 0; ; i++) {
      try {
        return await client.SSUBSCRIBE(channels, listener, bufferMode);
      } catch (err) {
        if (!(err instanceof ErrorReply)) {
          throw err;
        }

        const isRedirect = err.message.startsWith('MOVED');

        if (++i > maxCommandRedirections) {
          if (isRedirect) {
            throw new MaxCommandRedirectionsError(err);
          }
          throw err;
        }

        if (isRedirect) {
          await this._self._slots.rediscover(client);
          client = await this._self._slots.getShardedPubSubClient(firstChannel, bounded);
          continue;
        }

        throw err;
      }
    }
  }

  sSubscribe = this.SSUBSCRIBE;

  SUNSUBSCRIBE<T extends boolean = false>(
    channels: string | Array<string>,
    listener?: PubSubListener<T>,
    bufferMode?: T
  ) {
    return this._self._slots.executeShardedUnsubscribeCommand(
      Array.isArray(channels) ? channels[0] : channels,
      client => client.SUNSUBSCRIBE(channels, listener, bufferMode)
    );
  }

  resubscribeAllPubSubListeners(allListeners: Partial<PubSubListeners>): Promise<unknown> {
    const promises: Array<Promise<unknown>> = [];
    // This is internal recovery, not a call the user made: a failover, a
    // `MOVED` or a slot migration has already taken these listeners off the
    // old queue, so giving up on a slow connect would drop them for good.
    // Wait without a limit and let the failure be reported instead.
    const UNBOUNDED = false;

    if (allListeners.CHANNELS) {
      for(const [channel, listeners] of allListeners.CHANNELS) {
        listeners.buffers.forEach(bufListener => {
          promises.push(this.subscribe(channel, bufListener, true, UNBOUNDED));
        });
        listeners.strings.forEach(strListener => {
          promises.push(this.subscribe(channel, strListener, undefined, UNBOUNDED));
        });
      }
    }

    if (allListeners.PATTERNS) {
      for (const [channel, listeners] of allListeners.PATTERNS) {
        listeners.buffers.forEach(bufListener => {
          promises.push(this.pSubscribe(channel, bufListener, true, UNBOUNDED));
        });
        listeners.strings.forEach(strListener => {
          promises.push(this.pSubscribe(channel, strListener, undefined, UNBOUNDED));
        });
      }
    }

    if (allListeners.SHARDED) {
      for (const [channel, listeners] of allListeners.SHARDED) {
        listeners.buffers.forEach(bufListener => {
          promises.push(this.sSubscribe(channel, bufListener, true, UNBOUNDED));
        });
        listeners.strings.forEach(strListener => {
          promises.push(this.sSubscribe(channel, strListener, undefined, UNBOUNDED));
        });
      }
    }

    // Promise.all attaches a handler to every promise, so a failed subscribe
    // can never become an unhandled rejection; callers observe the first error.
    return Promise.all(promises);
  }

  sUnsubscribe = this.SUNSUBSCRIBE;

  /**
   * @internal
   * Detach and return every pub/sub listener across the cluster. Paired with
   * {@link RedisCluster.prototype._extendAllPubSubListeners} so the
   * multi-database client can move subscriptions to another cluster on
   * failover.
   */
  _removeAllPubSubListeners() {
    return this._self._slots.removeAllPubSubListeners();
  }

  /**
   * @internal
   * Adopt pub/sub listeners extracted from another cluster: seeded into this
   * cluster's own extractable pub/sub state synchronously, wire-confirmed
   * asynchronously. Counterpart of
   * {@link RedisCluster.prototype._removeAllPubSubListeners}.
   */
  _extendAllPubSubListeners(allListeners: PubSubListeners) {
    return this._self._slots.extendAllPubSubListeners(allListeners);
  }

  /**
   * @deprecated Use `close` instead.
   */
  quit() {
    return this._self._slots.quit();
  }

  /**
   * @deprecated Use `destroy` instead.
   */
  disconnect() {
    return this._self._slots.disconnect();
  }

  close() {
    this._self._slots.clientSideCache?.onPoolClose();
    return this._self._slots.close();
  }

  destroy() {
    this._self._slots.clientSideCache?.onPoolClose();
    return this._self._slots.destroy();
  }

  nodeClient(node: ShardNode<M, F, S, RESP, TYPE_MAPPING>) {
    return this._self._slots.nodeClient(node);
  }

  /**
   * Returns a random node from the cluster.
   * Userful for running "forward" commands (like PUBLISH) on a random node.
   */
  getRandomNode() {
    return this._self._slots.getRandomNode();
  }

  /**
   * Get a random node from a slot.
   * Useful for running readonly commands on a slot.
   */
  getSlotRandomNode(slot: number) {
    return this._self._slots.getSlotRandomNode(slot);
  }

  /**
   * Returns the connected node client responsible for the given key's slot.
   * Useful for connection-level operations that the cluster client does not expose
   * directly, such as `WATCH` followed by `MULTI`/`EXEC`:
   *
   * ```javascript
   * const nodeClient = await cluster.getNodeClientForKey(key);
   * await nodeClient.WATCH(key);
   * const value = await nodeClient.GET(key);
   * const reply = await nodeClient.MULTI()
   *   .SET(key, calculateNewValue(value))
   *   .EXEC(); // `null` if `key` changed, retry
   * ```
   *
   * @param key - The key whose slot determines the node.
   * @param isReadonly - If `true`, may return a replica client; otherwise returns the slot master.
   */
  getNodeClientForKey(key: RedisArgument, isReadonly?: boolean) {
    return this._self._slots.getClientForKey(key, isReadonly);
  }

  /**
   * @deprecated use `.masters` instead
   * TODO
   */
  getMasters() {
    return this.masters;
  }

  /**
   * @deprecated use `.slots[<SLOT>]` instead
   * TODO
   */
  getSlotMaster(slot: number) {
    return this.slots[slot].master;
  }
}
