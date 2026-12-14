import type { RedisClusterClientOptions, RedisClusterOptions } from '.';
import { ClientClosedError, ClientOfflineError, DisconnectsClientError, ErrorReply, MaxCommandRedirectionsError, RootNodesUnavailableError, TimeoutError } from '../errors';
import RedisClient, { RedisClientOptions, RedisClientType } from '../client';
import type { CommandToWrite } from '../client/commands-queue';
import { EventEmitter } from 'node:stream';
import { ChannelListeners, PUBSUB_TYPE, PubSubListeners, PubSubTypeListeners } from '../client/pub-sub';
import { RedisArgument, RedisFunctions, RedisModules, RedisScripts, RespVersions, TypeMapping, DEFAULT_RESP } from '../RESP/types';
import calculateSlot from '../utils/calculate-slot';
import { RedisSocketOptions } from '../client/socket';
import { BasicPooledClientSideCache, PooledClientSideCacheProvider } from '../client/cache';
import { SMIGRATED_EVENT, SMigratedEvent, dbgMaintenance } from '../client/enterprise-maintenance-manager';
import { ClientRole } from '../client/identity';
import ClusterReconnectionTracker from './cluster-reconnection-tracker';
import { FieldsetRegistry } from '../himport/registry';
import { DEFAULT_COMMAND_TIMEOUT } from '../defaults';

interface NodeAddress {
  host: string;
  port: number;
}

export type NodeAddressMap = {
  [address: string]: NodeAddress;
} | ((address: string) => NodeAddress | undefined);

/** Subscribes again, on the nodes that now own them, the listeners taken off a node. */
export type ResubscribeListeners = (listeners: Partial<PubSubListeners>) => void;

/**
 * Sticky-cursor binding: which node served a RediSearch cursor. FT.CURSOR
 * READ/DEL carry no key, so hash-slot routing can't reach the coordinator that
 * minted the cursor — we pin by `address` ("host:port"), the durable handle
 * (clients are recreated on reconnect/topology refresh, addresses aren't).
 */
export interface CursorBinding {
  address: string;
  /**
   * The server's real cursor id, kept as a string: FT cursor ids are uint64
   * and `Number` would lose precision above 2^53. The caller only ever sees
   * the client-minted token this binding is keyed by.
   */
  cursorId: string;
  createdAt: number;
  maxIdleMs?: number;
}

/**
 * Fallback idle TTL for the opportunistic cursor-binding sweep when the
 * FT.AGGREGATE didn't declare MAXIDLE. Mirrors the RediSearch default (300s)
 * so abandoned cursors don't leak the binding map (timer-free, like
 * `smigratedSeqIdsSeen`).
 */
const DEFAULT_CURSOR_MAX_IDLE_MS = 300_000;

/**
 * One in-flight cluster-wide SCAN-family chain (see
 * `request-response-policies/scan-cursor.ts`) — shared by every command with
 * this per-node-cursor shape (SCAN, BLESS SCAN, ...). Cursors are per-node
 * state, so a cluster-wide iteration walks the masters one at a time: the
 * entry pins the node currently being scanned, the real server cursor to
 * resume it with, the masters already exhausted (tracked by address so a
 * topology refresh mid-scan doesn't rescan or skip nodes that survived), and
 * the wire label of the command that started the chain — tokens are minted
 * from one shared counter, so a lookup must reject a token that was minted by
 * a *different* command instead of resuming its chain with the wrong cursor.
 */
export interface ScanCursorEntry {
  address: string;
  cursor: string;
  visited: Set<string>;
  createdAt: number;
  // Wire label ('SCAN', 'BLESS SCAN', ...) of the command that minted this
  // token
  label: string;
}

export interface Node<
  M extends RedisModules,
  F extends RedisFunctions,
  S extends RedisScripts,
  RESP extends RespVersions,
  TYPE_MAPPING extends TypeMapping
> {
  address: string;
  client?: RedisClientType<M, F, S, RESP, TYPE_MAPPING>;
  connectPromise?: Promise<RedisClientType<M, F, S, RESP, TYPE_MAPPING>>;
}

export interface ShardNode<
  M extends RedisModules,
  F extends RedisFunctions,
  S extends RedisScripts,
  RESP extends RespVersions,
  TYPE_MAPPING extends TypeMapping
> extends Node<M, F, S, RESP, TYPE_MAPPING>, NodeAddress {
  id: string;
  readonly: boolean;
}

export interface MasterNode<
  M extends RedisModules,
  F extends RedisFunctions,
  S extends RedisScripts,
  RESP extends RespVersions,
  TYPE_MAPPING extends TypeMapping
> extends ShardNode<M, F, S, RESP, TYPE_MAPPING> {
  pubSub?: {
    connectPromise?: Promise<RedisClientType<M, F, S, RESP, TYPE_MAPPING>>;
    client: RedisClientType<M, F, S, RESP, TYPE_MAPPING>;
  };
}

export interface Shard<
  M extends RedisModules,
  F extends RedisFunctions,
  S extends RedisScripts,
  RESP extends RespVersions,
  TYPE_MAPPING extends TypeMapping
> {
  master: MasterNode<M, F, S, RESP, TYPE_MAPPING>;
  replicas?: Array<ShardNode<M, F, S, RESP, TYPE_MAPPING>>;
  nodesIterator?: IterableIterator<ShardNode<M, F, S, RESP, TYPE_MAPPING>>;
}

type ShardWithReplicas<
  M extends RedisModules,
  F extends RedisFunctions,
  S extends RedisScripts,
  RESP extends RespVersions,
  TYPE_MAPPING extends TypeMapping
> = Shard<M, F, S, RESP, TYPE_MAPPING> & Required<Pick<Shard<M, F, S, RESP, TYPE_MAPPING>, 'replicas'>>;

type PubSubNode<
  M extends RedisModules,
  F extends RedisFunctions,
  S extends RedisScripts,
  RESP extends RespVersions,
  TYPE_MAPPING extends TypeMapping
> = (
    Omit<Node<M, F, S, RESP, TYPE_MAPPING>, 'client'> &
    Required<Pick<Node<M, F, S, RESP, TYPE_MAPPING>, 'client'>> &
    { toResubscribe?: PubSubToResubscribe }
  );

type PubSubToResubscribe = Record<
  PUBSUB_TYPE['CHANNELS'] | PUBSUB_TYPE['PATTERNS'],
  PubSubTypeListeners
>;

// `setTimeout` fires at once for a longer delay, so a long connect deadline
// arms in steps and re-arms until it really passes (as command-deadlines.ts does).
const MAX_TIMER_DELAY = 2 ** 31 - 1;

// One command waiting on a node's in-flight connect, with its own deadline.
type ConnectWaiter<
  M extends RedisModules,
  F extends RedisFunctions,
  S extends RedisScripts,
  RESP extends RespVersions,
  TYPE_MAPPING extends TypeMapping
> = {
  resolve: (client: RedisClientType<M, F, S, RESP, TYPE_MAPPING>) => void;
  reject: (err: unknown) => void;
};

// Listeners move to the new pub/sub client only once its connect resolves, so
// between `#initiatePubSubClient()` and that point they live nowhere the client
// can report them. A refresh landing in that window used to read an empty set
// and drop them; `pubSubNode.toResubscribe` keeps them recoverable until the
// resubscribe actually lands.
function mergePubSubTypeListeners(
  into: PubSubTypeListeners,
  from?: PubSubTypeListeners
): PubSubTypeListeners {
  if (!from) return into;

  for (const [channel, listeners] of from.entries()) {
    const existing = into.get(channel);
    if (!existing) {
      into.set(channel, listeners);
      continue;
    }

    for (const listener of listeners.buffers) existing.buffers.add(listener);
    for (const listener of listeners.strings) existing.strings.add(listener);
  }

  return into;
}

export function groupCommandsByDestination<
  M extends RedisModules,
  F extends RedisFunctions,
  S extends RedisScripts,
  RESP extends RespVersions,
  TYPE_MAPPING extends TypeMapping
>(
  commands: CommandToWrite[],
  slots: Array<Shard<M, F, S, RESP, TYPE_MAPPING>>,
  fallback?: MasterNode<M, F, S, RESP, TYPE_MAPPING>
) {
  const byDestination = new Map<
    MasterNode<M, F, S, RESP, TYPE_MAPPING>,
    CommandToWrite[]
  >();
  // Commands with neither a resolvable slot owner nor a fallback - the
  // caller must settle these explicitly (e.g. reject them) instead of
  // silently dropping them, since they were already removed from the
  // source queue by the time this is called.
  const unrouted: CommandToWrite[] = [];

  for (const command of commands) {
    const destination = command.slotNumber === undefined ?
      fallback :
      slots[command.slotNumber]?.master ?? fallback;

    if (!destination) {
      unrouted.push(command);
      continue;
    }

    const group = byDestination.get(destination);
    if (group) {
      group.push(command);
    } else {
      byDestination.set(destination, [command]);
    }
  }

  return { byDestination, unrouted };
}

/**
 * Splits commands extracted from a dying node's queue into the queued tail of
 * a chain (MULTI/pipeline) whose head is already sent (out of view, in
 * `#waitingForReply`) and everything else, which is safe to relocate as-is.
 *
 * Only used on full node loss: the connection is about to be destroyed, so
 * the in-flight chain's tail is rejected rather than relocated - relocating a
 * fragment of an already-partially-sent chain would run it out of order or
 * split it across two connections. This doesn't apply to partial slot
 * migration, where the source connection survives and keeps its in-flight
 * chain intact.
 */
export function splitInFlightChainTail(
  commands: CommandToWrite[],
  chainInExecution: symbol | undefined
) {
  const inFlightChainTail = chainInExecution === undefined
    ? []
    : commands.filter(command => command.chainId === chainInExecution);
  const relocatable = inFlightChainTail.length === 0
    ? commands
    : commands.filter(command => command.chainId !== chainInExecution);

  return { inFlightChainTail, relocatable };
}

export type OnShardedChannelMovedError = (
  err: unknown,
  channel: string,
  listeners?: ChannelListeners
) => void;

export default class RedisClusterSlots<
  M extends RedisModules,
  F extends RedisFunctions,
  S extends RedisScripts,
  RESP extends RespVersions,
  TYPE_MAPPING extends TypeMapping
> {
  static #SLOTS = 16384;

  readonly #options;
  readonly #clientFactory;
  readonly #emit: EventEmitter['emit'];
  readonly #resubscribe: ResubscribeListeners;
  readonly #clusterClientId: string;
  readonly #reconnectionTracker: ClusterReconnectionTracker;
  slots = new Array<Shard<M, F, S, RESP, TYPE_MAPPING>>(RedisClusterSlots.#SLOTS);
  masters = new Array<MasterNode<M, F, S, RESP, TYPE_MAPPING>>();
  replicas = new Array<ShardNode<M, F, S, RESP, TYPE_MAPPING>>();
  readonly nodeByAddress = new Map<string, MasterNode<M, F, S, RESP, TYPE_MAPPING> | ShardNode<M, F, S, RESP, TYPE_MAPPING>>();
  pubSubNode?: PubSubNode<M, F, S, RESP, TYPE_MAPPING>;
  #pubSubDrainEpoch = 0;
  clientSideCache?: PooledClientSideCacheProvider;
  /**
   * One fieldset registry for the whole cluster: HIMPORT PREPARE fans out to all masters
   * via the policy layer, and every node client (including MOVED/rediscovered nodes and
   * SMIGRATED destinations) must lazily re-prepare from the same registrations.
   */
  readonly #himportRegistry: FieldsetRegistry;

  /** The cluster-wide registry, exposed so `RedisCluster.duplicate()` can share it. */
  get himportRegistry() {
    return this.#himportRegistry;
  }
  smigratedSeqIdsSeen = new Set<number>;
  /**
   * Per-instance sticky FT cursor bindings, keyed by the client-minted virtual
   * token (the value the caller holds in place of the server's cursor id).
   * Server cursor ids are minted per node and can collide across shards;
   * client tokens come from one sequence and cannot.
   */
  readonly cursorBindings = new Map<string, CursorBinding>();
  /** Per-instance cluster-wide SCAN chains, keyed by the virtual cursor token. */
  readonly scanCursors = new Map<string, ScanCursorEntry>();
  #cursorTokenSeq = 0;
  #topologyRefreshPromise?: Promise<boolean | void>;

  #isOpen = false;
  // set by close()/destroy(), cleared by connect(): unlike !#isOpen, it isn't
  // set before the first connect()
  #shutDown = false;
  // nodes that left the topology (a slot migration, a refresh, or close() /
  // destroy()): nothing tracks them any more, so nodeClient() must not open a
  // connection for one, even after a later connect()
  #removedNodes = new WeakSet<ShardNode<M, F, S, RESP, TYPE_MAPPING>>();

  get isOpen() {
    return this.#isOpen;
  }

  #isReady = false;

  get isReady() {
    return this.#isReady;
  }

  #validateOptions(options?: RedisClusterOptions<M, F, S, RESP, TYPE_MAPPING>) {
    if (options?.clientSideCache && (options?.RESP ?? DEFAULT_RESP) !== 3) {
      throw new Error('Client Side Caching is only supported with RESP3');
    }
  }

  constructor(
    options: RedisClusterOptions<M, F, S, RESP, TYPE_MAPPING>,
    emit: EventEmitter['emit'],
    clusterClientId: string,
    resubscribe: ResubscribeListeners = () => {}
  ) {
    this.#validateOptions(options);
    this.#options = options;
    this.#himportRegistry = options.himportRegistry ?? new FieldsetRegistry();
    this.#clusterClientId = clusterClientId;
    this.#reconnectionTracker = new ClusterReconnectionTracker(options.topologyRefreshOnReconnectionAttemptStrategy);

    if (options?.clientSideCache) {
      if (options.clientSideCache instanceof PooledClientSideCacheProvider) {
        this.clientSideCache = options.clientSideCache;
      } else {
        this.clientSideCache = new BasicPooledClientSideCache(options.clientSideCache)
      }
    }

    this.#clientFactory = RedisClient.factory(this.#options);
    this.#emit = emit;
    this.#resubscribe = resubscribe;
  }

  async connect() {
    if (this.#isOpen) {
      throw new Error('Cluster already open');
    }

    this.#isOpen = true;
    this.#isReady = false;
    this.#shutDown = false;
    try {
      await this.#discoverWithRootNodes();
      // `destroy()` may have run while discovery was in flight; if so, this
      // resolution is stale and must not resurrect readiness for a session
      // that's already been torn down.
      if (this.#isOpen) {
        this.#isReady = true;
        this.#emit('connect');
      }
    } catch (err) {
      this.#isOpen = false;
      this.#isReady = false;
      throw err;
    }
  }

  async #discoverWithRootNodes() {
    const start = Math.floor(Math.random() * this.#options.rootNodes.length);
    for (let i = start; i < this.#options.rootNodes.length; i++) {
      if (!this.#isOpen) throw new Error('Cluster closed');
      if (await this.#discover(this.#options.rootNodes[i])) {
        return;
      }
    }

    for (let i = 0; i < start; i++) {
      if (!this.#isOpen) throw new Error('Cluster closed');
      if (await this.#discover(this.#options.rootNodes[i])) {
        return;
      }
    }

    // a destroy() during the last root node's discovery is a close, not an outage
    if (!this.#isOpen) throw new Error('Cluster closed');
    throw new RootNodesUnavailableError();
  }

  #resetSlots() {
    this.slots = new Array(RedisClusterSlots.#SLOTS);
    this.masters = [];
    this.replicas = [];
    this._randomNodeIterator = undefined;
  }

  async #discover(rootNode: RedisClusterClientOptions) {
    this.clientSideCache?.clear();
    this.clientSideCache?.disable();

    try {
      const addressesInUse = new Set<string>(),
        promises: Array<Promise<unknown>> = [],
        eagerConnect = this.#options.minimizeConnections !== true;
      let pubSubResubscribe: Promise<unknown> | undefined;

      const shards = await this.#getShards(rootNode);
      // destroy() may have run while the shards were in flight — building
      // node clients now would leak them past teardown
      if (!this.#isOpen) return false;
      this.#resetSlots(); // Reset slots AFTER shards have been fetched to prevent a race condition
      for (const { from, to, master, replicas } of shards) {
        const shard: Shard<M, F, S, RESP, TYPE_MAPPING> = {
          master: this.#initiateSlotNode(master, false, eagerConnect, addressesInUse, promises)
        };

        if (this.#options.useReplicas) {
          shard.replicas = replicas.map(replica =>
            this.#initiateSlotNode(replica, true, eagerConnect, addressesInUse, promises)
          );
        }

        for (let i = from; i <= to; i++) {
          this.slots[i] = shard;
        }
      }

      if (this.pubSubNode) {
        const reconnectingAddresses = this.#reconnectionTracker.reconnectingAddresses,
          addressLeft = !addressesInUse.has(this.pubSubNode.address),
          reconnectingWithAlternative =
            !this.pubSubNode.client.isReady &&
            reconnectingAddresses.has(this.pubSubNode.address) &&
            this.#hasAlternativePubSubCandidate(this.pubSubNode.address, reconnectingAddresses);

        if (addressLeft || reconnectingWithAlternative) {
          const pending = this.pubSubNode.toResubscribe,
            drained = this.pubSubNode.client._getQueue().removeAllPubSubListeners(),
            channelsListeners = mergePubSubTypeListeners(
              drained[PUBSUB_TYPE.CHANNELS],
              pending?.[PUBSUB_TYPE.CHANNELS]
            ),
            patternsListeners = mergePubSubTypeListeners(
              drained[PUBSUB_TYPE.PATTERNS],
              pending?.[PUBSUB_TYPE.PATTERNS]
            );

          this.#reconnectionTracker.removeClient(this.pubSubNode.client._clientId);
          this.pubSubNode.client.destroy();
          this.pubSubNode = undefined;

          if (channelsListeners.size || patternsListeners.size) {
            const resubscribe = this.#initiatePubSubClient(
              {
                [PUBSUB_TYPE.CHANNELS]: channelsListeners,
                [PUBSUB_TYPE.PATTERNS]: patternsListeners
              },
              reconnectingWithAlternative ? reconnectingAddresses : undefined
            );

            // Report on the re-init itself, so a failure is heard whenever it
            // lands — including after the bounded wait below has given up. A
            // superseded attempt is expected; anything else means the listeners
            // are gone and the caller has to hear about it.
            resubscribe.catch(err => {
              if (err instanceof ClientClosedError && this.#isOpen) return;
              if (this.#isOpen) this.#emit('error', err);
            });

            // Unlike the node connects, this one is awaited below: a subscriber
            // whose pub/sub node left the topology would otherwise miss
            // everything published between the refresh returning and the
            // resubscribe landing. The wait is bounded so an unreachable
            // replacement cannot hang the refresh, which is the point of #3592 —
            // running out of patience here is not a failure, and the catch above
            // still reports one if the re-init genuinely fails.
            pubSubResubscribe = this.#raceConnectTimeout(resubscribe).catch(() => {});
          }
        }
      }

      //Keep only the nodes that are still in use
      for (const [address, node] of this.nodeByAddress.entries()) {
        const inUse = addressesInUse.has(address),
          { pubSub } = node as MasterNode<M, F, S, RESP, TYPE_MAPPING>;
        // a master demoted to a replica stays, but loses its pub/sub client like an unused node
        const demotedWithPubSub = node.readonly && pubSub !== undefined;
        if (inUse && !demotedWithPubSub) continue;

        if (pubSub) {
          const listeners = pubSub.client._getQueue().removeAllPubSubListeners();
          if (listeners.CHANNELS.size || listeners.PATTERNS.size || listeners.SHARDED.size) {
            this.#resubscribe(listeners);
          }
        }

        if (!inUse && node.client) {
          this.#reconnectionTracker.removeClient(node.client._clientId);
          // Never-sent commands in the offline queue never went on the wire, so
          // they can follow the slots to the new owner. destroy() would flush
          // them with DisconnectsClientError (#3735). Already-sent commands stay
          // on this client and keep that flush behavior.
          this.#relocateUnsentCommands(node.client);
          node.client.destroy();
          node.client = undefined;
        }

        if (pubSub) {
          this.#reconnectionTracker.removeClient(pubSub.client._clientId);
          pubSub.client.destroy();
          (node as MasterNode<M, F, S, RESP, TYPE_MAPPING>).pubSub = undefined;
        }

        if (!inUse) {
          this.nodeByAddress.delete(address);
          this.#removedNodes.add(node);
        }
      }

      // Install the slot map without waiting for the node and pub/sub
      // connections (#3592): one unreachable node must cost only its own
      // shard, not hang `connect()` or a topology refresh. The connects keep
      // warming in the background; their failures surface through the
      // clients' own `node-error` events and, for a node that never becomes
      // ready, through `topologyRefreshOnReconnectionAttemptStrategy`. A
      // pub/sub resubscribe failure is emitted by its own catch above, so this
      // only keeps a detached node connect rejection from going unhandled.
      for (const promise of promises) {
        promise.catch(() => {});
      }

      // The node connects stay detached (#3592); this one does not — see above.
      if (pubSubResubscribe) await pubSubResubscribe;

      this.clientSideCache?.enable();

      return true;
    } catch (err) {
      // after destroy() nobody may be listening for 'error' any more
      if (this.#isOpen) this.#emit('error', err);
      return false;
    }
  }

  /**
   * Moves never-sent commands off a client that's about to be destroyed onto
   * their current slot owners. Mirrors the full-node-loss path in
   * `#handleSmigrated`: the queued tail of a chain whose head is already in
   * `#waitingForReply`, commands with no resolvable slot owner, and commands
   * whose destination has no client are rejected with DisconnectsClientError.
   * Already-sent commands stay on the source queue for `destroy()` to flush.
   */
  #relocateUnsentCommands(sourceClient: RedisClientType<M, F, S, RESP, TYPE_MAPPING>) {
    const remainingCommands = sourceClient._getQueue().extractAllCommands();
    if (remainingCommands.length === 0) return;

    const chainInExecution = sourceClient._getQueue().chainInExecution;
    const { inFlightChainTail, relocatable } = splitInFlightChainTail(remainingCommands, chainInExecution);

    if (inFlightChainTail.length > 0) {
      sourceClient._getQueue().rejectCommands(inFlightChainTail, new DisconnectsClientError());
    }

    if (relocatable.length === 0) return;

    const { byDestination, unrouted } = groupCommandsByDestination(relocatable, this.slots);

    if (unrouted.length > 0) {
      sourceClient._getQueue().rejectCommands(unrouted, new DisconnectsClientError());
    }

    for (const [destNode, commands] of byDestination) {
      if (destNode.client) {
        destNode.client._getQueue().prependCommandsToWrite(commands);
        destNode.client._unpause();
      } else {
        sourceClient._getQueue().rejectCommands(commands, new DisconnectsClientError());
      }
    }
  }

  #handleSmigrated = async (event: SMigratedEvent) => {
    dbgMaintenance(`[CSlots]: handle smigrated`, JSON.stringify(event, null, 2));

    if (this.smigratedSeqIdsSeen.has(event.seqId)) {
      dbgMaintenance(`[CSlots]: sequence id ${event.seqId} already seen, abort`)
      return
    }
    this.smigratedSeqIdsSeen.add(event.seqId);

    for (const entry of event.entries) {
      const sourceAddress = `${entry.source.host}:${entry.source.port}`;
      const sourceNode = this.nodeByAddress.get(sourceAddress);
      dbgMaintenance(`[CSlots]: Looking for sourceAddress=${sourceAddress}. Available addresses in nodeByAddress: ${Array.from(this.nodeByAddress.keys()).join(', ')}`);
      if (!sourceNode) {
        dbgMaintenance(`[CSlots]: address ${sourceAddress} not in 'nodeByAddress', skipping this entry`);
        continue;
      }
      if (sourceNode.client === undefined) {
        dbgMaintenance(`[CSlots]: Node for ${sourceAddress} does not have a client, skipping this entry`);
        continue;
      }
      // Keep the source's client for the whole migration: if it terminates while
      // we await below, the 'terminated' handler clears sourceNode.client.
      const sourceClient = sourceNode.client;

      // Track all slots being moved for this entry (used for pubsub listener handling)
      const allMovingSlots = new Set<number>();
      // Destination nodes paused but not yet unpaused — must be flushed in the catch path.
      const pausedDestNodes = new Set<MasterNode<M, F, S, RESP, TYPE_MAPPING>>();

      try {
        // 1. Pausing
        // 1.1 Normal
        sourceClient._pause();
        // 1.2 Sharded pubsub
        if ('pubSub' in sourceNode) {
          sourceNode.pubSub?.client._pause();
        }

        // 2. Process each destination: create nodes, update slot mappings, extract commands, unpause
        let lastDestNode: MasterNode<M, F, S, RESP, TYPE_MAPPING> | undefined;
        for (const { addr: { host, port }, slots } of entry.destinations) {
          const destinationAddress = `${host}:${port}`;
          let destMasterNode: MasterNode<M, F, S, RESP, TYPE_MAPPING> | undefined = this.nodeByAddress.get(destinationAddress);
          dbgMaintenance(`[CSlots]: Looking for destAddress=${destinationAddress}. Found in nodeByAddress: ${destMasterNode ? 'YES' : 'NO'}`);
          let destShard: Shard<M, F, S, RESP, TYPE_MAPPING>;

          // 2.1 Create new Master if needed
          if (!destMasterNode) {
            const promises: Promise<unknown>[] = [];
            destMasterNode = this.#initiateSlotNode({ host: host, port: port, id: `smigrated-${host}:${port}` }, false, true, new Set(), promises);
            await Promise.all([...promises, this.#initiateShardedPubSubClient(destMasterNode)]);
            // Pause new destination until migration is complete
            destMasterNode.client?._pause();
            destMasterNode.pubSub?.client._pause();
            pausedDestNodes.add(destMasterNode);
            // In case destination node didnt exist, this means Shard didnt exist as well, so creating a new Shard is completely fine
            destShard = {
              master: destMasterNode
            };
          } else {
            // DEBUG: Log all master hosts/ports in slots array to diagnose mismatch
            const allMasters = [...new Set(this.slots)].map(s => `${s.master.host}:${s.master.port}`);
            dbgMaintenance(`[CSlots]: Searching for shard with host=${host}, port=${port}. Available masters in slots: ${allMasters.join(', ')}`);
            // In case destination node existed, this means there was a Shard already, so its best if we can find it.
            const existingShard = this.slots.find(shard => shard.master.host === host && shard.master.port === port);
            if (!existingShard) {
              dbgMaintenance("Could not find shard");
              throw new Error('Could not find shard');
            }
            destShard = existingShard;
            // Pause existing destination during command transfer
            destMasterNode.client?._pause();
            destMasterNode.pubSub?.client._pause();
            pausedDestNodes.add(destMasterNode);
          }

          // Track last destination for slotless commands later
          lastDestNode = destMasterNode;

          // 3. Convert slots to Set and update shard mappings
          const destinationSlots = new Set<number>();
          for (const slot of slots) {
            if (typeof slot === 'number') {
              this.slots[slot] = destShard;
              destinationSlots.add(slot);
              allMovingSlots.add(slot);
            } else {
              for (let s = slot[0]; s <= slot[1]; s++) {
                this.slots[s] = destShard;
                destinationSlots.add(s);
                allMovingSlots.add(s);
              }
            }
          }
          dbgMaintenance(`[CSlots]: Updated slots to point to destination ${destMasterNode.address}. Sample slots: ${Array.from(slots).slice(0, 5).join(', ')}${slots.length > 5 ? '...' : ''}`);

          // 4. Extract commands for this destination's slots and prepend to destination queue
          //
          // Note: unlike the full-node-loss path below, this doesn't reject an
          // in-flight chain's queued tail - the source connection here isn't
          // destroyed, it keeps serving its remaining slots, so rejecting the
          // tail wouldn't undo whatever the server thinks is still an open
          // transaction on that connection. Instead, extractCommandsForSlots()
          // itself leaves an in-flight chain's tail (and anything queued after
          // it) on source to preserve ordering; see its docstring.
          const commandsForDestination = sourceClient._getQueue().extractCommandsForSlots(destinationSlots);
          if (commandsForDestination.length > 0) {
            if (destMasterNode.client) {
              destMasterNode.client._getQueue().prependCommandsToWrite(commandsForDestination);
              dbgMaintenance(`[CSlots]: Extracted ${commandsForDestination.length} commands for ${destinationSlots.size} slots, prepended to ${destMasterNode.address}`);
            } else {
              sourceClient._getQueue().rejectCommands(commandsForDestination, new DisconnectsClientError());
              dbgMaintenance(`[CSlots]: Rejected ${commandsForDestination.length} commands for ${destinationSlots.size} slots because ${destMasterNode.address} has no client`);
            }
          }

          // 5. Unpause destination
          destMasterNode.client?._unpause();
          destMasterNode.pubSub?.client._unpause();
          pausedDestNodes.delete(destMasterNode);
        }

        dbgMaintenance(`[CSlots]: Total ${allMovingSlots.size} slots moved from ${sourceAddress}. Sample: ${Array.from(allMovingSlots).slice(0, 10).join(', ')}${allMovingSlots.size > 10 ? '...' : ''}`);

        // 6. Wait for inflight commands on source to complete (with timeout to prevent hangs)
        const INFLIGHT_TIMEOUT_MS = 5000; // 5 seconds max wait for inflight commands
        const inflightClients: Array<{ client: RedisClientType<M, F, S, RESP, TYPE_MAPPING>, promise: Promise<boolean> }> = [];
        const inflightOptions = { timeoutMs: INFLIGHT_TIMEOUT_MS, flushOnTimeout: true };

        inflightClients.push({ client: sourceClient, promise: sourceClient._getQueue().waitForInflightCommandsToComplete(inflightOptions) });
        if ('pubSub' in sourceNode && sourceNode.pubSub !== undefined) {
          inflightClients.push({ client: sourceNode.pubSub.client, promise: sourceNode.pubSub.client._getQueue().waitForInflightCommandsToComplete(inflightOptions) });
        }
        if (this.pubSubNode?.address === sourceAddress) {
          inflightClients.push({ client: this.pubSubNode.client, promise: this.pubSubNode.client._getQueue().waitForInflightCommandsToComplete(inflightOptions) });
        }
        const flushedOnTimeout = await Promise.all(inflightClients.map(({ promise }) => promise));
        // A client whose pending commands were flushed must not keep reading from
        // the same socket: the server may still send the replies for the flushed
        // commands, and the queue would hand them to whatever was sent after the
        // flush (replies carry no correlation to their commands). Dropping the
        // connection lets the regular reconnect handling bring up a clean one.
        // Irrelevant for a source that lost all its slots - its clients are
        // destroyed in step 7.
        const desyncedClients = inflightClients.filter((_, i) => flushedOnTimeout[i]).map(({ client }) => client);

        // 7. Handle source cleanup
        const sourceStillHasSlots = this.slots.find(slot => slot.master.address === sourceAddress) !== undefined;

        if (sourceStillHasSlots) {
          // Handle sharded pubsub listeners for moving slots
          if ('pubSub' in sourceNode) {
            const listeners = sourceNode.pubSub?.client._getQueue().removeShardedPubSubListenersForSlots(allMovingSlots);
            if (listeners) this.#resubscribe(listeners);
          }

          // The source keeps serving its remaining slots, so a desynced
          // connection would get reused - drop it before unpausing (see step 6)
          for (const client of desyncedClients) {
            dbgMaintenance(`[CSlots]: Dropping connection of ${sourceAddress} client after inflight flush, late replies can no longer be matched to commands`);
            client._resetDesyncedConnection(new TimeoutError('Connection dropped after in-flight commands were flushed during slot migration: late replies can no longer be matched to their commands'));
          }

          // Unpause source since it still has slots
          sourceClient._unpause();
          if ('pubSub' in sourceNode) {
            sourceNode.pubSub?.client._unpause();
          }
        } else {
          // Source has no slots left - move remaining commands to their current slot owners
          const remainingCommands = sourceClient._getQueue().extractAllCommands();
          if (remainingCommands.length > 0) {
            // A chain (MULTI/pipeline) that's already partially written to the
            // socket has the rest of its commands sitting in `#waitingForReply`,
            // out of view. The tail still in `#toWrite` can't be safely
            // relocated on its own - it would run as a fragment of the
            // transaction on a different node than the part already sent.
            const chainInExecution = sourceClient._getQueue().chainInExecution;
            const { inFlightChainTail, relocatable } = splitInFlightChainTail(remainingCommands, chainInExecution);

            if (inFlightChainTail.length > 0) {
              sourceClient._getQueue().rejectCommands(inFlightChainTail, new DisconnectsClientError());
              dbgMaintenance(`[CSlots]: Rejected ${inFlightChainTail.length} commands from a chain already partially sent to the server, can't be safely relocated`);
            }

            if (relocatable.length > 0) {
              const { byDestination: commandsByDestination, unrouted } = groupCommandsByDestination(relocatable, this.slots, lastDestNode);

              if (unrouted.length > 0) {
                sourceClient._getQueue().rejectCommands(unrouted, new DisconnectsClientError());
                dbgMaintenance(`[CSlots]: Rejected ${unrouted.length} commands with no resolvable slot owner and no fallback destination`);
              }

              for (const [destNode, commands] of commandsByDestination) {
                if (destNode.client) {
                  destNode.client._getQueue().prependCommandsToWrite(commands);
                  // Trigger write scheduling since commands were added after destination was unpaused
                  destNode.client._unpause();
                  dbgMaintenance(`[CSlots]: Moved ${commands.length} remaining commands to ${destNode.address}`);
                } else {
                  sourceClient._getQueue().rejectCommands(commands, new DisconnectsClientError());
                  dbgMaintenance(`[CSlots]: Rejected ${commands.length} remaining commands because ${destNode.address} has no client`);
                }
              }
            }
          }

          if ('pubSub' in sourceNode) {
            const listeners = sourceNode.pubSub?.client._getQueue().removeAllPubSubListeners();
            if (listeners) this.#resubscribe(listeners);
          }

          // Remove all local references to the dying shard's clients
          this.masters = this.masters.filter(master => master.address !== sourceAddress);
          this.replicas = this.replicas.filter(replica => replica.address !== sourceAddress);
          this.nodeByAddress.delete(sourceAddress);
          this.#removedNodes.add(sourceNode);
          // If the source terminated while we awaited, a concurrent nodeClient()
          // may have connected a replacement. Close it now, before anything below
          // can throw: the node is untracked, so nothing else ever would.
          const replacement = sourceNode.client;
          if (replacement !== undefined && replacement !== sourceClient) {
            sourceNode.client = undefined;
            sourceNode.connectPromise = undefined;
            this.#reconnectionTracker.removeClient(replacement._clientId);
            replacement.destroy();
          }

          // Handle pubSubNode replacement BEFORE destroying source connections
          // This ensures subscriptions are resubscribed on a new node before the old connection is lost
          if (this.pubSubNode?.address === sourceAddress) {
            // a refresh in the connect window parks the listeners on
            // `toResubscribe`, where the live client cannot report them
            const pending = this.pubSubNode.toResubscribe,
              channelsListeners = mergePubSubTypeListeners(
                this.pubSubNode.client.getPubSubListeners(PUBSUB_TYPE.CHANNELS),
                pending?.[PUBSUB_TYPE.CHANNELS]
              ),
              patternsListeners = mergePubSubTypeListeners(
                this.pubSubNode.client.getPubSubListeners(PUBSUB_TYPE.PATTERNS),
                pending?.[PUBSUB_TYPE.PATTERNS]
              );

            const oldPubSubClient = this.pubSubNode.client;

            if (channelsListeners.size || patternsListeners.size) {
              await this.#initiatePubSubClient({
                [PUBSUB_TYPE.CHANNELS]: channelsListeners,
                [PUBSUB_TYPE.PATTERNS]: patternsListeners
              });
            } else {
              this.pubSubNode = undefined;
            }

            this.#reconnectionTracker.removeClient(oldPubSubClient._clientId);
            oldPubSubClient.destroy();
          }

          // Destroy source connections (use destroy() instead of close() since the node is being removed
          // and close() can hang if the server is not responding)
          this.#reconnectionTracker.removeClient(sourceClient._clientId);
          sourceClient.destroy();
          if ('pubSub' in sourceNode && sourceNode.pubSub) {
            this.#reconnectionTracker.removeClient(sourceNode.pubSub.client._clientId);
            sourceNode.pubSub.client.destroy();
          }
        }
      } catch (err: unknown) {
        dbgMaintenance(`[CSlots]: Error during SMIGRATED handling for source ${sourceAddress}: ${err}`);
        // Ensure we unpause source on error to prevent deadlock
        sourceClient._unpause();
        if ('pubSub' in sourceNode) {
          sourceNode.pubSub?.client._unpause();
        }
        // Unpause any destination nodes that were paused but not yet unpaused.
        // Without this they would remain frozen indefinitely, blocking all queued commands.
        for (const node of pausedDestNodes) {
          node.client?._unpause();
          node.pubSub?.client._unpause();
        }
        this.#emit('error', err)
      }
    }
  }

  async #getShards(rootNode: RedisClusterClientOptions) {
    const options = this.#clientOptionsDefaults(rootNode)!;
    options.socket ??= {};
    options.socket.reconnectStrategy = false;
    options.RESP = this.#options.RESP;
    options.commandOptions = undefined;
    options.maintNotifications = 'disabled';

    // TODO: find a way to avoid type casting
    const client = await this.#clientFactory(options as RedisClientOptions<M, F, S, RESP, {}>)
      .on('error', err => this.#emit('error', err))
      .connect();

    try {
      // switch to `CLUSTER SHARDS` when Redis 7.0 will be the minimum supported version
      return await client.clusterSlots();
    } finally {
      client.destroy();
    }
  }

  #getNodeAddress(address: string): NodeAddress | undefined {
    switch (typeof this.#options.nodeAddressMap) {
      case 'object':
        return this.#options.nodeAddressMap[address];

      case 'function':
        return this.#options.nodeAddressMap(address);
    }
  }

  #nodeClientOptions(node: NodeAddress & { address: string }): RedisClusterClientOptions {
    return {
      socket: this.#getNodeAddress(node.address) ?? {
        host: node.host,
        port: node.port
      }
    };
  }

  #clientOptionsDefaults(options?: RedisClientOptions<M, F, S, RESP, TYPE_MAPPING>) {
    if (!this.#options.defaults) return options;

    let socket;
    if (this.#options.defaults.socket) {
      socket = {
        ...this.#options.defaults.socket,
        ...options?.socket
      };
    } else {
      socket = options?.socket;
    }

    return {
      ...this.#options.defaults,
      ...options,
      socket: socket as RedisSocketOptions
    };
  }

  #initiateSlotNode(
    shard: NodeAddress & { id: string; },
    readonly: boolean,
    eagerConnent: boolean,
    addressesInUse: Set<string>,
    promises: Array<Promise<unknown>>
  ) {
    const address = `${shard.host}:${shard.port}`;

    let node = this.nodeByAddress.get(address);
    if (!node) {
      node = {
        ...shard,
        address,
        readonly,
        client: undefined,
        connectPromise: undefined
      };

      if (eagerConnent) {
        promises.push(this.#createNodeClient(node));
      }

      this.nodeByAddress.set(address, node);
    } else if (node.readonly !== readonly) {
      node.readonly = readonly;

      if (readonly && node.client) {
        const { client } = node;
        this.#reconnectionTracker.removeClient(client._clientId);
        client.close().catch(() => client.destroy());
        node.client = undefined;
        // the pending connect belongs to the client just closed
        node.connectPromise = undefined;

        if (eagerConnent) {
          promises.push(this.#createNodeClient(node));
        }
      }
    }

    if (!addressesInUse.has(address)) {
      addressesInUse.add(address);
      (readonly ? this.replicas : this.masters).push(node);
    }

    return node;
  }

  #createClient(node: ShardNode<M, F, S, RESP, TYPE_MAPPING>, readonly = node.readonly) {
    const socket =
      this.#getNodeAddress(node.address) ??
      { host: node.host, port: node.port, };
    const clientInfo = Object.freeze({
      host: socket.host,
      port: socket.port,
    });
    const address = node.address;
    const emit = this.#emit;
    const client = this.#clientFactory(this.#clientOptionsDefaults({
      clientSideCache: this.clientSideCache,
      // only when the cluster has a type mapping, so the node falls back to its own
      ...(this.#options.commandOptions?.typeMapping !== undefined && {
        cacheTypeMapping: this.#options.commandOptions.typeMapping
      }),
      himportRegistry: this.#himportRegistry,
      RESP: this.#options.RESP,
      socket,
      readonly,
    }));
    client._setIdentity(ClientRole.CLUSTER_NODE, this.#clusterClientId);
    client
      .on('error', error => emit('node-error', error, clientInfo))
      .on('reconnecting', () => {
        emit('node-reconnecting', clientInfo);

        // A node that never became ready counts too (#3592): without this, a
        // node that is down from the start never triggers the topology
        // refresh that would move its slots after a failover.
        this.#onNodeReconnectionAttempt(client._clientId, address);
      })
      .on('ready', () => {
        this.#reconnectionTracker.removeClient(client._clientId);
      })
      .on('ready', () => emit('node-ready', clientInfo))
      .on('terminated', () => {
        // reconnectStrategy gave up (e.g. after a socket timeout), so this client
        // is closed for good. Drop it so the next nodeClient() call connects a
        // fresh one, instead of failing every command for the node's slots with
        // ClientClosedError. 'terminated' never fires on close() or QUIT, so a
        // client still draining is left alone. Guard on identity: #discover may
        // have swapped in a newer client for this node.
        // Only a node's data client is handled here: for the pub/sub clients this
        // method also builds, node.client is the data client, so this returns.
        if (node.client !== client) return;
        node.client = undefined;
        this.#reconnectionTracker.removeClient(client._clientId);
        // 'terminated' is emitted just before the socket error that rejects the
        // pending commands with the real cause; destroy after that, or they'd
        // get DisconnectsClientError instead.
        queueMicrotask(() => client.destroy());
      })
      .on('connect', () => emit('node-connect', clientInfo))
      .once('end', () => {
        this.#reconnectionTracker.removeClient(client._clientId);
        emit('node-disconnect', clientInfo);
      })
      .on(SMIGRATED_EVENT, this.#handleSmigrated)
      .on('__MOVED', async (allPubSubListeners: PubSubListeners) => {
        await this.rediscover(client);
        this.#resubscribe(allPubSubListeners);
      });

    return client;
  }

  #createNodeClient(node: ShardNode<M, F, S, RESP, TYPE_MAPPING>, readonly?: boolean) {
    const client = node.client = this.#createClient(node, readonly);
    const connectPromise: Promise<RedisClientType<M, F, S, RESP, TYPE_MAPPING>> = node.connectPromise = client.connect()
      .catch(err => {
        // Terminal connect failure (reconnectStrategy gave up). Drop the dead
        // client so the next nodeClient() call retries with a fresh one, and
        // destroy it so its ClientRegistry entry and listeners don't leak.
        // Guard on identity: #discover may have swapped in a new client while
        // this connect was in flight — never clobber that one.
        if (node.client === client) node.client = undefined;
        client.destroy();
        throw err;
      })
      .finally(() => {
        // a newer client of this node may own `connectPromise` by now
        if (node.connectPromise === connectPromise) node.connectPromise = undefined;
      });
    return connectPromise;
  }

  nodeClient(node: ShardNode<M, F, S, RESP, TYPE_MAPPING>): Promise<RedisClientType<M, F, S, RESP, TYPE_MAPPING>> {
    // if the node is connecting
    if (node.connectPromise)
      return this.#waitForNodeClient(node, node.client, node.connectPromise);
    // if the node is connected
    if (node.client)
      return Promise.resolve(node.client);
    // a caller still holding a node (e.g. an in-flight scan) must not open a
    // connection once the cluster is shut down, or once the node has left the
    // topology: nothing would track or close it
    if (this.#shutDown || this.#removedNodes.has(node))
      return Promise.reject(new ClientClosedError());
    // if the node is disconnected
    const connectPromise = this.#createNodeClient(node);
    return this.#waitForNodeClient(node, node.client, connectPromise);
  }

  // One settlement handler per `connectPromise`, fanned out to its waiters.
  // Attaching per waiter instead would retain a handler for every command
  // that waited on an unreachable node until its connect finally settles,
  // and a caller retrying after each timeout would add another every time.
  #connectWaiters = new WeakMap<
    Promise<RedisClientType<M, F, S, RESP, TYPE_MAPPING>>,
    Set<ConnectWaiter<M, F, S, RESP, TYPE_MAPPING>>
  >();

  // Waiting for a connecting node is bounded by the cluster's command timeout
  // (#3592): unbounded, an unreachable node held its commands forever. A
  // `commandOptions.timeout` of `undefined` or `0` disables the command
  // timeout, so it keeps the unbounded wait here too — the command queue
  // skips its own timer for both.
  #raceConnectTimeout(
    connectPromise: Promise<RedisClientType<M, F, S, RESP, TYPE_MAPPING>>
  ): Promise<RedisClientType<M, F, S, RESP, TYPE_MAPPING>> {
    const { timeout } = { timeout: DEFAULT_COMMAND_TIMEOUT, ...this.#options?.commandOptions };
    if (!timeout) return connectPromise;

    let waiters = this.#connectWaiters.get(connectPromise);
    if (!waiters) {
      const set = waiters = new Set<ConnectWaiter<M, F, S, RESP, TYPE_MAPPING>>();
      this.#connectWaiters.set(connectPromise, set);

      const settle = (
        notify: (waiter: ConnectWaiter<M, F, S, RESP, TYPE_MAPPING>) => void
      ) => {
        this.#connectWaiters.delete(connectPromise);
        // copy first: notifying resolves each waiter's promise, and a
        // continuation must not mutate the set being iterated
        const settling = [...set];
        set.clear();
        for (const waiter of settling) notify(waiter);
      };

      connectPromise.then(
        client => settle(waiter => waiter.resolve(client)),
        err => settle(waiter => waiter.reject(err))
      );
    }

    const set = waiters;
    return new Promise((resolve, reject) => {
      // `setTimeout` fires at once for a delay past MAX_TIMER_DELAY, so a long
      // timeout arms in steps and re-arms until the deadline really passes,
      // the way the command queue's deadlines do.
      const deadline = performance.now() + timeout;
      let timer: ReturnType<typeof setTimeout>;

      const arm = () => {
        const remaining = deadline - performance.now();
        if (remaining <= 0) {
          // drop this waiter so an outage does not accumulate them
          set.delete(waiter);
          reject(new TimeoutError());
          return;
        }

        timer = setTimeout(arm, Math.min(MAX_TIMER_DELAY, Math.max(1, Math.ceil(remaining))));
      };

      const waiter: ConnectWaiter<M, F, S, RESP, TYPE_MAPPING> = {
        resolve: client => {
          clearTimeout(timer);
          resolve(client);
        },
        reject: err => {
          clearTimeout(timer);
          reject(err);
        }
      };

      arm();
      set.add(waiter);
    });
  }

  async #waitForNodeClient(
    node: ShardNode<M, F, S, RESP, TYPE_MAPPING>,
    client: RedisClientType<M, F, S, RESP, TYPE_MAPPING> | undefined,
    connectPromise: Promise<RedisClientType<M, F, S, RESP, TYPE_MAPPING>>
  ): Promise<RedisClientType<M, F, S, RESP, TYPE_MAPPING>> {
    try {
      return await this.#raceConnectTimeout(connectPromise);
    } catch (err) {
      // A refresh closed this client before it connected because the node
      // changed role. The node is still in the cluster, so use its new client.
      if (
        err instanceof ClientClosedError &&
        this.#isOpen &&
        node.client !== client &&
        this.nodeByAddress.get(node.address) === node
      ) {
        return this.nodeClient(node);
      }

      throw err;
    }
  }

  #runningRediscoverPromise?: Promise<void>;

  async rediscover(startWith?: RedisClientType<M, F, S, RESP>, excludedAddresses?: ReadonlySet<string>): Promise<void> {
    this.#runningRediscoverPromise ??= this.#rediscover(startWith, excludedAddresses)
      .finally(() => {
        this.#runningRediscoverPromise = undefined
      });
    return this.#runningRediscoverPromise;
  }

  async #rediscover(startWith?: RedisClientType<M, F, S, RESP>, excludedAddresses?: ReadonlySet<string>): Promise<void> {
    if (startWith && await this.#discover(startWith.options!)) return;

    if (await this.#discoverWithKnownNodes(excludedAddresses)) return;

    return this.#discoverWithRootNodes();
  }

  async #discoverWithKnownNodes(excludedAddresses?: ReadonlySet<string>) {
    const candidates: Array<ShardNode<M, F, S, RESP, TYPE_MAPPING>> = [];
    const deferredCandidates: Array<ShardNode<M, F, S, RESP, TYPE_MAPPING>> = [];
    const seen = new Set<string>();

    for (const nodes of [this.masters, this.replicas]) {
      for (const node of nodes) {
        if (excludedAddresses?.has(node.address) || seen.has(node.address)) continue;

        seen.add(node.address);

        if (node.client?.isReady) {
          candidates.push(node);
        } else {
          deferredCandidates.push(node);
        }
      }
    }

    return (
      await this.#discoverWithKnownNodeCandidates(candidates) ||
      await this.#discoverWithKnownNodeCandidates(deferredCandidates)
    );
  }

  async #discoverWithKnownNodeCandidates(candidates: Array<ShardNode<M, F, S, RESP, TYPE_MAPPING>>) {
    if (!candidates.length) {
      return false;
    }

    const start = Math.floor(Math.random() * candidates.length);
    for (let i = 0; i < candidates.length; i++) {

      if (!this.#isOpen) {
        continue;
      }

      const candidate = candidates[(start + i) % candidates.length];
      if (await this.#discover(this.#nodeClientOptions(candidate))) {
        return true;
      }
    }

    return false;
  }

  #onNodeReconnectionAttempt(clientId: string, address: string) {
    let shouldRefresh: boolean;
    try {
      shouldRefresh = this.#reconnectionTracker.onReconnectionAttempt(clientId, address);
    } catch (err) {
      this.#emit('error', err);
      return;
    }

    if (shouldRefresh) {
      this.#scheduleTopologyRefresh(this.#reconnectionTracker.reconnectingAddresses);
    }
  }

  #scheduleTopologyRefresh(excludedAddresses: ReadonlySet<string>) {
    if (!this.#isOpen || this.#topologyRefreshPromise) return;

    this.#topologyRefreshPromise = this.rediscover(undefined, new Set(excludedAddresses))
      // a refresh cut short by destroy() rejects with 'Cluster closed' — nobody
      // may be listening for 'error' any more
      .catch(err => {
        if (this.#isOpen) this.#emit('error', err);
      })
      .finally(() => {
        this.#topologyRefreshPromise = undefined;
      });
  }

  /**
   * @deprecated Use `close` instead.
   */
  quit(): Promise<void> {
    return this.#destroy(client => client.quit());
  }

  /**
   * @deprecated Use `destroy` instead.
   */
  disconnect(): Promise<void> {
    return this.#destroy(client => client.disconnect());
  }

  close() {
    return this.#destroy(client => client.close());
  }

  /**
   * @internal
   * Detach and return every pub/sub listener across the cluster: channels and
   * patterns live on the dedicated pub/sub node, sharded listeners on each
   * shard's pub/sub connection. Used by the multi-database client to hand
   * subscriptions to another cluster on failover — removal (not a copy) stops a
   * recovering old cluster re-delivering to the same listeners.
   */
  removeAllPubSubListeners(): PubSubListeners {
    this.#pubSubDrainEpoch++;
    const merged: PubSubListeners = {
      [PUBSUB_TYPE.CHANNELS]: new Map(),
      [PUBSUB_TYPE.PATTERNS]: new Map(),
      [PUBSUB_TYPE.SHARDED]: new Map()
    };

    const drain = (client: RedisClientType<M, F, S, RESP, TYPE_MAPPING>) => {
      const listeners = client._getQueue().removeAllPubSubListeners();
      for (const type of [PUBSUB_TYPE.CHANNELS, PUBSUB_TYPE.PATTERNS, PUBSUB_TYPE.SHARDED] as const) {
        for (const [channel, channelListeners] of listeners[type]) {
          merged[type].set(channel, channelListeners);
        }
      }
    };

    if (this.pubSubNode) {
      drain(this.pubSubNode.client);
      // listeners parked by a refresh that is still connecting live on
      // `toResubscribe`, not on the client, so drain them too
      const pending = this.pubSubNode.toResubscribe;
      if (pending) {
        for (const type of [PUBSUB_TYPE.CHANNELS, PUBSUB_TYPE.PATTERNS] as const) {
          mergePubSubTypeListeners(merged[type], pending[type]);
        }
      }
      // server-side subscriber state is per-connection: destroy the drained
      // connection or the server keeps pushing every publish to a client with
      // zero listeners; a later subscribe recreates the node lazily
      this.#reconnectionTracker.removeClient(this.pubSubNode.client._clientId);
      this.pubSubNode.client.destroy();
      this.pubSubNode = undefined;
    }
    for (const master of this.masters) {
      if (master.pubSub) {
        drain(master.pubSub.client);
        this.#reconnectionTracker.removeClient(master.pubSub.client._clientId);
        master.pubSub.client.destroy();
        master.pubSub = undefined;
      }
    }

    return merged;
  }

  /**
   * @internal
   * Adopt listeners handed over from another cluster (the multi-database
   * client moves subscriptions with the traffic on failover). Seeds the
   * target pub/sub clients' listener maps SYNCHRONOUSLY — those maps are what
   * {@link removeAllPubSubListeners} extracts, so a second failover arriving
   * mid-adoption still finds every listener; the wire subscribes ride each
   * client's own connect/handshake replay. Resolves once the wire confirms.
   */
  extendAllPubSubListeners(allListeners: PubSubListeners): Promise<unknown> {
    const promises: Array<Promise<unknown>> = [];

    const channels = allListeners[PUBSUB_TYPE.CHANNELS];
    const patterns = allListeners[PUBSUB_TYPE.PATTERNS];
    if (channels.size || patterns.size) {
      if (!this.pubSubNode) {
        if (this.masters.length === 0) {
          promises.push(Promise.reject(new Error('cannot adopt pub/sub listeners: no known cluster nodes')));
        } else {
          // sync side-effect: assigns this.pubSubNode with a connecting client
          promises.push(this.#initiatePubSubClient());
        }
      }
      if (this.pubSubNode) {
        promises.push(
          this.pubSubNode.client.extendPubSubListeners(PUBSUB_TYPE.CHANNELS, channels),
          this.pubSubNode.client.extendPubSubListeners(PUBSUB_TYPE.PATTERNS, patterns)
        );
      }
    }

    for (const [channel, listeners] of allListeners[PUBSUB_TYPE.SHARDED]) {
      const master = this.slots[calculateSlot(channel)]?.master;
      if (!master) {
        promises.push(Promise.reject(
          new Error(`cannot adopt sharded pub/sub listeners for "${channel}": unknown slot owner`)
        ));
        continue;
      }
      if (!master.pubSub) {
        // sync side-effect: assigns master.pubSub with a connecting client
        promises.push(this.#initiateShardedPubSubClient(master));
      }
      promises.push(
        master.pubSub!.client.extendPubSubChannelListeners(PUBSUB_TYPE.SHARDED, channel, listeners)
      );
    }

    // Promise.all attaches a handler to every promise — a failed connect or
    // subscribe surfaces to the caller instead of as an unhandled rejection
    return Promise.all(promises);
  }

  destroy() {
    this.#isOpen = false;
    this.#isReady = false;
    this.#pubSubDrainEpoch++;
    this.#shutDown = true;

    for (const client of this.#clients()) {
      client.destroy();
    }

    if (this.pubSubNode) {
      this.pubSubNode.client.destroy();
      this.pubSubNode = undefined;
    }

    this.#resetSlots();
    this.#retireNodes();
    this.#reconnectionTracker.clear();
    this.#emit('disconnect');
  }

  #retireNodes() {
    for (const node of this.nodeByAddress.values()) this.#removedNodes.add(node);
    this.nodeByAddress.clear();
  }

  *#clients() {
    for (const master of this.masters) {
      if (master.client) {
        yield master.client;
      }

      if (master.pubSub) {
        yield master.pubSub.client;
      }
    }

    for (const replica of this.replicas) {
      if (replica.client) {
        yield replica.client;
      }
    }
  }

  async #destroy(fn: (client: RedisClientType<M, F, S, RESP>) => Promise<unknown>): Promise<void> {
    this.#isOpen = false;
    this.#isReady = false;
    this.#pubSubDrainEpoch++;
    this.#shutDown = true;

    const promises = [];
    for (const client of this.#clients()) {
      promises.push(fn(client));
    }

    if (this.pubSubNode) {
      promises.push(fn(this.pubSubNode.client));
      this.pubSubNode = undefined;
    }

    this.#resetSlots();
    this.#retireNodes();
    this.#reconnectionTracker.clear();

    await Promise.allSettled(promises);
    this.#emit('disconnect');
  }

  #assertReady() {
    if (!this.#isOpen) {
      throw new ClientClosedError();
    }

    if (!this.#isReady) {
      throw new ClientOfflineError();
    }
  }

  /**
   * All fan-out target nodes (masters + replicas), WITHOUT connecting. The
   * caller connects each node lazily in its own per-node promise so a single
   * failed connect rejects only that node's execution — letting reducers such
   * as `one_succeeded` still see the reachable shards — instead of a `Promise.all`
   * over the connects failing the whole route up front. Excludes the dedicated
   * PubSub connection (not in `masters`/`replicas`).
   */
  getAllNodes() {
    this.#assertReady();

    return [...this.masters, ...this.replicas];
  }

  /** Master fan-out target nodes, WITHOUT connecting (see {@link getAllNodes}). */
  getAllMasterNodes() {
    this.#assertReady();

    return this.masters;
  }

  async getClientAndSlotNumber(
    firstKey: RedisArgument | undefined,
    isReadonly: boolean | undefined
  ): Promise<{
    client: RedisClientType<M, F, S, RESP, TYPE_MAPPING>,
    slotNumber?: number
  }> {
    this.#assertReady();

    // Only a keyless command (firstKey === undefined) goes to a random node.
    // The empty string is a valid Redis key, so `!firstKey` would wrongly route
    // it as keyless; use `=== undefined` to match the pinned-client path and the
    // parser's own checks.
    if (firstKey === undefined) {
      return {
        client: await this.nodeClient(this.getRandomNode())
      };
    }

    const slotNumber = calculateSlot(firstKey);
    if (!isReadonly) {
      return {
        client: await this.nodeClient(this.slots[slotNumber].master),
        slotNumber
      };
    }

    return {
      client: await this.nodeClient(this.getSlotRandomNode(slotNumber)),
      slotNumber
    };
  }

  getClientForKey(
    key: RedisArgument,
    isReadonly: boolean | undefined
  ): Promise<RedisClientType<M, F, S, RESP, TYPE_MAPPING>> {
    this.#assertReady();

    const slotNumber = calculateSlot(key);
    if (isReadonly) {
      return this.nodeClient(this.getSlotRandomNode(slotNumber));
    }

    return this.nodeClient(this.slots[slotNumber].master);
  }

  *#iterateAllNodes() {
    if (this.masters.length + this.replicas.length === 0) return
    let i = Math.floor(Math.random() * (this.masters.length + this.replicas.length));
    if (i < this.masters.length) {
      do {
        yield this.masters[i];
      } while (++i < this.masters.length);

      for (const replica of this.replicas) {
        yield replica;
      }
    } else {
      i -= this.masters.length;
      do {
        yield this.replicas[i];
      } while (++i < this.replicas.length);
    }

    while (true) {
      for (const master of this.masters) {
        yield master;
      }

      for (const replica of this.replicas) {
        yield replica;
      }
    }
  }

  _randomNodeIterator?: IterableIterator<ShardNode<M, F, S, RESP, TYPE_MAPPING>>;

  getRandomNode() {
    this.#assertReady();

    this._randomNodeIterator ??= this.#iterateAllNodes();
    return this._randomNodeIterator.next().value as ShardNode<M, F, S, RESP, TYPE_MAPPING>;
  }

  *#slotNodesIterator(slot: ShardWithReplicas<M, F, S, RESP, TYPE_MAPPING>) {
    let i = Math.floor(Math.random() * (1 + slot.replicas.length));
    if (i < slot.replicas.length) {
      do {
        yield slot.replicas[i];
      } while (++i < slot.replicas.length);
    }

    while (true) {
      yield slot.master;

      for (const replica of slot.replicas) {
        yield replica;
      }
    }
  }

  getSlotRandomNode(slotNumber: number) {
    const slot = this.slots[slotNumber];
    if (!slot.replicas?.length) {
      return slot.master;
    }

    slot.nodesIterator ??= this.#slotNodesIterator(slot as ShardWithReplicas<M, F, S, RESP, TYPE_MAPPING>);
    return slot.nodesIterator.next().value as ShardNode<M, F, S, RESP, TYPE_MAPPING>;
  }

  getMasterByAddress(address: string) {
    const master = this.nodeByAddress.get(address);
    if (!master) return;

    return this.nodeClient(master);
  }

  /**
   * Reverse-resolve a routed client to its node address. FT.AGGREGATE is
   * keyless, so the plan carries only the client; we need its address to bind
   * the cursor. Clients are few per cluster, so the linear scan is negligible.
   */
  nodeAddressByClient(client: RedisClientType<M, F, S, RESP, TYPE_MAPPING>): string | undefined {
    for (const [address, node] of this.nodeByAddress) {
      if (node.client === client) return address;
    }
    return undefined;
  }

  /**
   * Drop bindings idle past their MAXIDLE (or the default TTL). Opportunistic —
   * runs on each `bindCursor` so there's no timer to manage (see
   * `smigratedSeqIdsSeen`). Cheap: the map holds only live cursors.
   */
  #sweepStaleCursors(now: number) {
    for (const [key, binding] of this.cursorBindings) {
      const ttl = binding.maxIdleMs ?? DEFAULT_CURSOR_MAX_IDLE_MS;
      if (now - binding.createdAt > ttl) {
        this.cursorBindings.delete(key);
      }
    }
  }

  bindCursor(token: string, binding: Omit<CursorBinding, 'createdAt'>) {
    const now = Date.now();
    this.#sweepStaleCursors(now);
    this.cursorBindings.set(token, { ...binding, createdAt: now });
  }

  lookupCursor(token: string): CursorBinding | undefined {
    return this.cursorBindings.get(token);
  }

  evictCursor(token: string) {
    this.cursorBindings.delete(token);
  }

  /**
   * Mint a fresh virtual cursor token (cluster-wide SCAN chains, sticky FT
   * cursors). Tokens are what the client hands back to the caller in place of
   * the per-node server cursor: opaque, non-"0", never colliding with each
   * other. A plain counter keeps them valid-looking cursor values for callers
   * that treat the cursor as an opaque number.
   */
  mintCursorToken(): string {
    return String(++this.#cursorTokenSeq);
  }

  /**
   * Same opportunistic, timer-free sweep as `#sweepStaleCursors`: an abandoned
   * scan (caller stopped iterating mid-way) would otherwise leak its entry.
   */
  #sweepStaleScanCursors(now: number) {
    for (const [token, entry] of this.scanCursors) {
      if (now - entry.createdAt > DEFAULT_CURSOR_MAX_IDLE_MS) {
        this.scanCursors.delete(token);
      }
    }
  }

  bindScanCursor(token: string, address: string, cursor: string, visited: Set<string>, label: string) {
    const now = Date.now();
    this.#sweepStaleScanCursors(now);
    this.scanCursors.set(token, { address, cursor, visited, createdAt: now, label });
  }

  lookupScanCursor(token: string): ScanCursorEntry | undefined {
    return this.scanCursors.get(token);
  }

  evictScanCursor(token: string) {
    this.scanCursors.delete(token);
  }

  /**
   * First master (in current topology order) whose address is not in
   * `visited` — the next node a cluster-wide SCAN chain should walk.
   */
  nextScanTarget(visited: ReadonlySet<string>): string | undefined {
    return this.masters.find(master => !visited.has(master.address))?.address;
  }

  /**
   * `bounded` is the rule for every pub/sub wait here: a call the user made
   * races the command timeout (#3592), so an unreachable node cannot hang
   * `subscribe()` the way it used to hang `connect()`. Internal recovery —
   * resubscribing after a failover, a `MOVED`, or a slot migration — passes
   * `false` and waits as long as it takes, because the old queue has already
   * given up its listeners by then and a timeout would drop them for good.
   */
  async getPubSubClient(bounded = true): Promise<RedisClientType<M, F, S, RESP, TYPE_MAPPING>> {
    this.#assertReady();

    if (bounded) {
      if (!this.pubSubNode) return this.#raceConnectTimeout(this.#initiatePubSubClient());

      return this.pubSubNode.connectPromise ?
        this.#raceConnectTimeout(this.pubSubNode.connectPromise) :
        this.pubSubNode.client;
    }

    const drainEpoch = this.#pubSubDrainEpoch;
    let excludedAddresses: Set<string> | undefined;
    while (true) {
      this.#assertReady();

      const pubSubNode = this.pubSubNode;
      if (!pubSubNode) {
        const attempt = this.#initiatePubSubClient(undefined, excludedAddresses);
        const attemptedAddress = this.pubSubNode?.address;
        try {
          return await attempt;
        } catch (err) {
          if (err instanceof ClientClosedError && this.#isOpen && this.#pubSubDrainEpoch === drainEpoch) {
            if (attemptedAddress) {
              (excludedAddresses ??= new Set()).add(attemptedAddress);
            }
            continue;
          }
          throw err;
        }
      }

      if (!pubSubNode.connectPromise) {
        return pubSubNode.client;
      }

      try {
        return await pubSubNode.connectPromise;
      } catch (err) {
        // A topology refresh replaced or cleared the pinned pub/sub node while
        // this internal recovery call was waiting; follow the new pin instead
        // of surfacing ClientClosedError and dropping the caller's listeners.
        // If removeAllPubSubListeners() intentionally drained this cluster (e.g.
        // multi-db handoff), stop waiting so we do not recreate a pin here.
        if (
          err instanceof ClientClosedError &&
          this.#isOpen &&
          this.#pubSubDrainEpoch === drainEpoch &&
          this.pubSubNode !== pubSubNode
        ) {
          (excludedAddresses ??= new Set()).add(pubSubNode.address);
          continue;
        }
        throw err;
      }
    }
  }

  #hasAlternativePubSubCandidate(
    currentAddress: string,
    reconnectingAddresses: ReadonlySet<string>
  ): boolean {
    for (const node of this.masters) {
      if (node.address !== currentAddress && !reconnectingAddresses.has(node.address)) {
        return true;
      }
    }
    for (const node of this.replicas) {
      if (node.address !== currentAddress && !reconnectingAddresses.has(node.address)) {
        return true;
      }
    }
    return false;
  }

  async #initiatePubSubClient(
    toResubscribe?: PubSubToResubscribe,
    excludedAddresses?: ReadonlySet<string>
  ) {
    const allNodes: Array<ShardNode<M, F, S, RESP, TYPE_MAPPING>> = [
      ...this.masters,
      ...this.replicas
    ];
    const reconnecting = this.#reconnectionTracker.reconnectingAddresses;
    const healthy = allNodes.filter(
      n => !reconnecting.has(n.address) && !excludedAddresses?.has(n.address)
    );
    const ready = healthy.filter(n => n.client?.isReady);
    const candidates = ready.length ? ready : healthy.length ? healthy : allNodes;
    const node = candidates[Math.floor(Math.random() * candidates.length)],
      client = this.#createClient(node, false);

    const pubSubNode: PubSubNode<M, F, S, RESP, TYPE_MAPPING> = {
      address: node.address,
      client
    };

    pubSubNode.toResubscribe = toResubscribe;
    this.pubSubNode = pubSubNode;

    pubSubNode.connectPromise = client.connect()
      .then(async client => {
        if (this.pubSubNode !== pubSubNode) {
          client.destroy();
          throw new ClientClosedError();
        }

        if (toResubscribe) {
          try {
            await Promise.all([
              client.extendPubSubListeners(PUBSUB_TYPE.CHANNELS, toResubscribe[PUBSUB_TYPE.CHANNELS]),
              client.extendPubSubListeners(PUBSUB_TYPE.PATTERNS, toResubscribe[PUBSUB_TYPE.PATTERNS])
            ]);
          } catch (err) {
            // A newer attempt superseding this one destroys this client, and
            // destroy() flushes the in-flight subscribe with
            // DisconnectsClientError. The newer attempt already carries these
            // listeners, so report the supersession rather than that error —
            // the caller only treats ClientClosedError as expected.
            if (this.pubSubNode !== pubSubNode) {
              client.destroy();
              throw new ClientClosedError();
            }

            throw err;
          }

          if (this.pubSubNode !== pubSubNode) {
            client.destroy();
            throw new ClientClosedError();
          }
        }

        pubSubNode.connectPromise = undefined;
        pubSubNode.toResubscribe = undefined;
        return client;
      })
      .catch(err => {
        // Same supersession rule as the resubscribe phase above, for a
        // handshake cut short: a newer re-init destroys this client, so
        // connect() rejects with DisconnectsClientError. The replacement
        // already carries the listeners, so report the supersession rather
        // than a failure the caller would surface as a cluster `error`.
        if (this.pubSubNode !== pubSubNode) throw new ClientClosedError();

        this.pubSubNode = undefined;
        throw err;
      });

    return pubSubNode.connectPromise!;
  }

  async executeUnsubscribeCommand(
    unsubscribe: (client: RedisClientType<M, F, S, RESP>) => Promise<void>
  ): Promise<void> {
    const client = await this.getPubSubClient();
    await unsubscribe(client);

    if (!client.isPubSubActive && this.pubSubNode?.client === client) {
      this.#reconnectionTracker.removeClient(client._clientId);
      client.destroy();
      this.pubSubNode = undefined;
    }
  }

  /** See `getPubSubClient()` for what `bounded` means. */
  getShardedPubSubClient(channel: string, bounded = true): Promise<RedisClientType<M, F, S, RESP, TYPE_MAPPING>> {
    this.#assertReady();

    return this.#shardedPubSubClient(channel, bounded);
  }

  // `sharded-channel-moved` recovery takes `bounded: false`. By the time it
  // runs, the old queue has already handed over its listeners, so a timeout
  // would leave the replacement client ready with an empty listener map and
  // nothing left to resubscribe from — the subscription would be lost for
  // good. A caller-facing ssubscribe/sunsubscribe can safely fail instead.
  #shardedPubSubClient(
    channel: string,
    bounded: boolean
  ): Promise<RedisClientType<M, F, S, RESP, TYPE_MAPPING>> {
    const { master } = this.slots[calculateSlot(channel)];
    const wait = (connectPromise: Promise<RedisClientType<M, F, S, RESP, TYPE_MAPPING>>) =>
      bounded ? this.#raceConnectTimeout(connectPromise) : connectPromise;

    if (!master.pubSub) return wait(this.#initiateShardedPubSubClient(master));
    return master.pubSub.connectPromise ?
      wait(master.pubSub.connectPromise) :
      Promise.resolve(master.pubSub.client);
  }

  async #initiateShardedPubSubClient(master: MasterNode<M, F, S, RESP, TYPE_MAPPING>) {
    const client = this.#createClient(master, false);

    client.on('sharded-channel-moved', async (channel, listeners) => {
      const maxCommandRedirections = this.#options.maxCommandRedirections ?? 16;
      try {
        let refreshFrom = client;
        for (let redirections = 0; ; redirections++) {
          await this.rediscover(refreshFrom);
          // unbounded: see #shardedPubSubClient
          const redirectTo = await this.#shardedPubSubClient(channel, false);
          try {
            await redirectTo.extendPubSubChannelListeners(
              PUBSUB_TYPE.SHARDED,
              channel,
              listeners
            );
            return;
          } catch (err) {
            // a refresh that was already running when the slot moved can
            // return the old owner, which answers MOVED
            if (!(err instanceof ErrorReply) || !err.message.startsWith('MOVED')) throw err;
            if (redirections >= maxCommandRedirections) throw new MaxCommandRedirectionsError(err);
            refreshFrom = redirectTo;
          }
        }
      } catch (err) {
        this.#emit('sharded-channel-moved-error', err, channel, listeners);
      }
    });


    const pubSub: NonNullable<MasterNode<M, F, S, RESP, TYPE_MAPPING>['pubSub']> = { client };
    master.pubSub = pubSub;

    // a pub/sub move can destroy this client mid-connect and seat a
    // replacement before the rejection lands: clear the slot only if it is
    // still ours, or the stale rejection orphans the replacement
    pubSub.connectPromise = client.connect()
      .then(client => {
        pubSub.connectPromise = undefined;
        return client;
      })
      .catch(err => {
        if (master.pubSub === pubSub) {
          master.pubSub = undefined;
        }
        throw err;
      });

    return pubSub.connectPromise;
  }



  async executeShardedUnsubscribeCommand(
    channel: string,
    unsubscribe: (client: RedisClientType<M, F, S, RESP, TYPE_MAPPING>) => Promise<void>
  ) {
    const { master } = this.slots[calculateSlot(channel)];
    if (!master.pubSub) return;

    // bounded like getShardedPubSubClient(): once ssubscribe has timed out on
    // an unreachable master, `master.pubSub` is already seated, so waiting on
    // its connect raw would hang sunsubscribe on exactly the dead node the
    // subscribe side now gives up on
    const client = master.pubSub.connectPromise ?
      await this.#raceConnectTimeout(master.pubSub.connectPromise) :
      master.pubSub.client;

    await unsubscribe(client);

    if (!client.isPubSubActive) {
      this.#reconnectionTracker.removeClient(client._clientId);
      client.destroy();
      master.pubSub = undefined;
    }
  }
}
