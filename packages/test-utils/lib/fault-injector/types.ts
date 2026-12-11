export type ActionType =
  | "dmc_restart"
  | "failover"
  | "reshard"
  | "sequence_of_actions"
  | "network_failure"
  | "execute_rlutil_command"
  | "execute_rladmin_command"
  | "migrate"
  | "bind"
  | "update_cluster_config"
  | "shard_failure"
  | "node_failure"
  | "node_remove"
  | "proxy_failure"
  | "cluster_failure"
  | "delete_database"
  | "create_database"
  | "slot_migrate"
  | "reset_cluster"
  | "wait_for_database_active";

export interface ActionRequest {
  type: ActionType;
  parameters?: {
    bdb_id?: string;
    [key: string]: unknown;
  };
}

export interface ActionStatus {
  status: string;
  error: unknown;
  output: string;
}

export interface DatabaseModule {
  module_name: string;
  // Add additional module properties as needed based on your Go struct
  [key: string]: unknown;
}

export interface ShardKeyRegexPattern {
  regex: string;
  // Add additional pattern properties as needed based on your Go struct
  [key: string]: unknown;
}

export interface CreateDatabaseConfig {
  name: string;
  port: number;
  memory_size: number;
  replication: boolean;
  eviction_policy: string;
  sharding: boolean;
  auto_upgrade: boolean;
  shards_count: number;
  module_list?: DatabaseModule[];
  oss_cluster: boolean;
  oss_cluster_api_preferred_ip_type?: string;
  proxy_policy?: string;
  shards_placement?: string;
  shard_key_regex?: ShardKeyRegexPattern[];
}

export interface DatabaseConfig {
  host: string;
  port: number;
  password: string;
  username: string;
  tls: boolean;
  bdbId: number;
}

export interface TriggerActionOptions {
  timeoutMs?: number;
  maxWaitTimeMs?: number;
}

export interface IFaultInjectorClient {
  triggerAction(action: Readonly<ActionRequest>, options?: TriggerActionOptions): Promise<ActionStatus>;
  listActionTriggers(actionName: string, effect: string): Promise<ActionTrigger[]>;
}

export interface ListActionTriggersResponse {
  effect: string,
  cluster: { index: number, nodes: number },
  triggers: ActionTrigger[]
}

export interface ActionTrigger {
  name: string,
  description: string,
  requirements: ActionTriggerRequirement[]
}

export interface ActionTriggerRequirement {
  dbconfig: CreateDatabaseConfig;
  cluster: unknown;
  description: string;
}

export type MultiDbTopology = "standalone" | "oss-cluster" | "active-active";

export interface MultiDbFailoverRequirement {
  config: MultiDbTopology;
  provision: "per_cluster" | "crdb";
  cluster: { min_clusters: number; actual_clusters: number };
  description: string;
  [key: string]: unknown;
}

export interface MultiDbFailoverTrigger {
  name: string;
  description: string;
  requirements: MultiDbFailoverRequirement[];
}

export interface MultiDbRawEndpoint {
  dns_name: string;
  port: number;
  addr?: string[];
  [key: string]: unknown;
}

export interface MultiDbInstance {
  cluster_index: number;
  bdb_id: number;
  endpoints: string[];
  raw_endpoints: MultiDbRawEndpoint[];
  username: string;
  password: string;
  tls: boolean;
}

export interface MultiDbSetup {
  setup_id: string;
  config: MultiDbTopology;
  provision: "per_cluster" | "crdb";
  crdb_guid: string | null;
  db_name: string;
  instances: MultiDbInstance[];
}

/** A client-visible effect of a topology change on a standalone database. */
export type StandaloneEffect =
  | "data_movement_conn_drop"
  | "data_movement_no_conn_drop"
  | "conn_drop"
  | "dns_resolution_change";

/** A server-side action that causes a {@link StandaloneEffect}. */
export interface StandaloneTrigger {
  /** The name to pass to the setup and trigger routes. */
  name: string;
  description: string;
  /** The database shapes the trigger can run on. The index of an entry is its variant index. */
  requirements: Array<{ config: string; dbconfig: unknown }>;
}

/** A database the fault injector created for one {@link StandaloneEffect} and trigger. */
export interface StandaloneSetup {
  setup_id: string;
  /** Always a string here; the fault injector may send a number. */
  bdb_id: string;
  effect: StandaloneEffect;
  trigger: string;
  cluster_index: number;
  db_name: string;
  /** `redis://` or `rediss://` URLs of the database. */
  endpoints: string[];
  password: string;
  tls: boolean;
}

/** Options of the proxy and network failure actions. */
export interface FailureActionOptions extends TriggerActionOptions {
  /** The database to act on. Default: the selected database. */
  bdbId?: string | number;
  /** Default: `0`. */
  clusterIndex?: number;
}
