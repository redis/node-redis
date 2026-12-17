import { setTimeout as sleep } from "node:timers/promises";
import {
  ActionFailedError,
  CreateDatabaseConfigType,
  FaultInjectorClient,
  getCreateDatabaseConfig,
  HttpStatusError,
  StandaloneEffect
} from "@redis/test-utils/lib/fault-injector";
import type { Effect } from "./matrix";

/**
 * A fault of the test environment, not of the client under test: the fault
 * injector is not reachable, or a database could not be provisioned or reached.
 * The message starts with `ENVIRONMENT:`.
 */
export class EnvironmentError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(`ENVIRONMENT: ${message}`, options);
    this.name = "EnvironmentError";
  }
}

/** How to reach the database of one test. */
export interface Connection {
  host: string;
  port: number;
  username: string;
  password: string;
  tls: boolean;
}

/**
 * The database of one test and the fault it can suffer. The same members work
 * for each scenario.
 */
export interface ScenarioEnvironment {
  readonly connection: Connection;
  /** The name of the trigger that causes the fault. */
  readonly trigger: string;
  /**
   * Starts the fault. Resolves when the fault injector reports it in place or finished.
   * @throws {Error} When the fault injector reports a failure
   */
  inject(): Promise<void>;
  /**
   * Ends the fault if it does not end by itself. Safe to call twice.
   * @throws {Error} When the fault injector reports a failure
   */
  restore(): Promise<void>;
  /**
   * Ends the fault, then deletes the database and the node state the test
   * created. Valid in each state. Safe to call twice.
   * @throws {Error} When state may remain on the cluster
   */
  teardown(): Promise<void>;
}

/**
 * How long the network block of `connection_timeout` lasts, in seconds. It must
 * last longer than `workloads.ts:BLOCKING_SOCKET_TIMEOUT_MS`, or the blocked
 * command ends with no error and the effect is not seen.
 */
export const NETWORK_BLOCK_S = 35;

const ACTION_WAIT = { maxWaitTimeMs: 5 * 60 * 1000 };
const CLUSTER_HEAL_LIMIT_MS = 3 * 60 * 1000;
const ACTIVE_WAIT_S = 120;

/**
 * Checks that the fault injector is reachable.
 * @throws {EnvironmentError} When `RE_FAULT_INJECTOR_URL` is not set or the
 * fault injector does not answer
 */
export async function preflight(): Promise<void> {
  const faultInjector = connectFaultInjector();
  try {
    await faultInjector.listActions();
  } catch (cause) {
    throw new EnvironmentError(`the fault injector does not answer: ${messageOf(cause)}`, { cause });
  }
}

/**
 * Creates a database on which the fault injector can cause `effect`.
 * @returns The environment, or the reason as a string when the fault injector
 * offers no trigger for the effect. Nothing is created in that case.
 * @throws {EnvironmentError} When provisioning fails
 */
export async function provision(effect: Effect): Promise<ScenarioEnvironment | string> {
  const faultInjector = connectFaultInjector();
  try {
    return await whileClusterHeals(() => VARIANTS[effect.scenario](faultInjector, effect));
  } catch (cause) {
    throw new EnvironmentError(`could not provision "${effect.name}": ${messageOf(cause)}`, { cause });
  }
}

// After a fault, the cluster refuses to create or delete a database until its
// nodes are healthy again. Only a failure the fault injector reported is tried
// again: after a timeout the first attempt can still finish, and a second
// create would then leave a database that no test removes.
async function whileClusterHeals<T>(run: () => Promise<T>): Promise<T> {
  for (const giveUpAt = Date.now() + CLUSTER_HEAL_LIMIT_MS; ; await sleep(10_000)) {
    try {
      return await run();
    } catch (error) {
      const reported = error instanceof ActionFailedError ||
        (error instanceof HttpStatusError && error.status >= 500);
      if (!reported || Date.now() > giveUpAt) throw error;
    }
  }
}

const VARIANTS: Record<
  Effect["scenario"],
  (faultInjector: FaultInjectorClient, effect: Effect) => Promise<ScenarioEnvironment | string>
> = {
  async topology_change(faultInjector, effect) {
    const [trigger] = await faultInjector.listActionTriggers("slot-migrate", effect.wireEffect);
    const dbconfig = trigger?.requirements[0]?.dbconfig;
    if (!dbconfig) return noTrigger(effect);

    const database = await faultInjector.createAndSelectDatabase(
      { ...dbconfig, name: databaseName() }, 0, ACTION_WAIT
    );
    return environment({
      connection: database,
      trigger: trigger.name,
      inject: () => faultInjector.triggerAction({
        type: "slot_migrate",
        parameters: { effect: effect.wireEffect, cluster_index: 0, trigger: trigger.name }
      }, ACTION_WAIT),
      remove: () => faultInjector.deleteDatabase(database.bdbId)
    });
  },

  async topology_change_standalone(faultInjector, effect) {
    const wireEffect = effect.wireEffect as StandaloneEffect;
    const [trigger] = await faultInjector.listStandaloneTriggers(wireEffect);
    if (!trigger) return noTrigger(effect);

    const setup = await faultInjector.standaloneSetup(wireEffect, trigger.name);
    const remove = () => faultInjector.standaloneTeardown(setup);
    let endpoint: URL;
    try {
      endpoint = new URL(setup.endpoints[0]);
    } catch (error) {
      await remove();
      throw error;
    }
    return environment({
      connection: {
        host: endpoint.hostname,
        port: Number(endpoint.port),
        username: decodeURIComponent(endpoint.username) || "default",
        password: setup.password,
        tls: setup.tls
      },
      trigger: trigger.name,
      inject: () => faultInjector.standaloneTrigger(setup, ACTION_WAIT),
      remove
    });
  },

  async connection_failure(faultInjector, effect) {
    // The schema lists the action types; GET /action lists the submitted jobs.
    const schema = await fetch(`${process.env.RE_FAULT_INJECTOR_URL}/openapi.json`);
    const { "x-action-parameters": actions = {} } = await schema.json() as Record<string, object>;
    if (!(effect.wireEffect in actions)) {
      return `the fault injector does not offer the "${effect.wireEffect}" action`;
    }

    const database = await faultInjector.createAndSelectDatabase(
      getCreateDatabaseConfig(CreateDatabaseConfigType.STANDALONE, databaseName()), 0, ACTION_WAIT
    );
    let startOwed = false;
    let blocked = false;
    const faults: Record<string, () => Promise<unknown>> = {
      connection_dropped: () => faultInjector.proxyFailure("restart", ACTION_WAIT),
      connection_refused: () => {
        // Owed before the stop is sent: a stop call that fails may still have
        // stopped the proxy, and teardown must then start it.
        startOwed = true;
        return faultInjector.proxyFailure("stop", ACTION_WAIT);
      },
      connection_timeout: () => {
        blocked = true;
        return faultInjector.networkFailure(NETWORK_BLOCK_S, ACTION_WAIT);
      }
    };
    return environment({
      connection: database,
      trigger: effect.wireEffect,
      inject: faults[effect.name],
      restore: async () => {
        if (!startOwed) return;
        await faultInjector.proxyFailure("start", { waitForActive: true, ...ACTION_WAIT });
        startOwed = false;
      },
      remove: async () => {
        // A delete sent right after the network block fails and leaves the
        // database in a state that no later delete can remove.
        if (blocked) await faultInjector.waitForDatabaseActive(ACTIVE_WAIT_S, ACTION_WAIT);
        await faultInjector.deleteDatabase(database.bdbId);
      }
    });
  }
};

function environment({ connection, trigger, inject, restore = async () => {}, remove }: {
  connection: Connection;
  trigger: string;
  inject: () => Promise<unknown>;
  restore?: () => Promise<void>;
  remove: () => Promise<unknown>;
}): ScenarioEnvironment {
  let removed = false;
  return {
    connection,
    trigger,
    inject: async () => {
      await inject();
    },
    restore,
    teardown: async () => {
      if (removed) return;
      try {
        await restore();
      } finally {
        await whileClusterHeals(remove);
        removed = true;
      }
    }
  };
}

function connectFaultInjector(): FaultInjectorClient {
  const url = process.env.RE_FAULT_INJECTOR_URL;
  if (!url) throw new EnvironmentError("RE_FAULT_INJECTOR_URL is not set");
  return new FaultInjectorClient(url);
}

// The prefix marks the databases of this suite, so that a leftover is easy to find.
function databaseName(): string {
  return `rsl-${Date.now().toString(36)}`;
}

function noTrigger(effect: Effect): string {
  return `the fault injector offers no trigger for "${effect.wireEffect}"`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
