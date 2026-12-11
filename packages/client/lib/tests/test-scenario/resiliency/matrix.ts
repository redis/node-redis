import assert from "node:assert";
import { setTimeout as sleep } from "node:timers/promises";
import {
  AbortError,
  ClientOfflineError,
  ConnectionTimeoutError,
  DisconnectsClientError,
  ErrorReply,
  MaxCommandRedirectionsError,
  SocketClosedUnexpectedlyError,
  SocketTimeoutError,
  TimeoutError
} from "../../../errors";
import { EnvironmentError, preflight, provision } from "./environment";
import { createScenarioClient, Observation, ScenarioClient, within, Workload } from "./workloads";

/** The type of client a test uses. */
export type ClientKind = "cluster" | "standalone";

/** One failure effect: what the client sees when a fault occurs. */
export interface Effect {
  scenario: "topology_change" | "topology_change_standalone" | "connection_failure";
  /** Unique name of the effect. */
  name: string;
  clientKind: ClientKind;
  /** The name the fault injector uses: an effect name, or an action type for `connection_failure`. */
  wireEffect: string;
  /** The longest time the workload may take to resume after the fault ends. */
  recoveryLimitMs: number;
  /** URL of the public issue of a client defect. The test is then pending. */
  knownFailure?: string;
}

/** The effects under test. Each one is a test in each column. */
export const EFFECTS: ReadonlyArray<Effect> = [
  { scenario: "topology_change", name: "endpoint_removed_added", clientKind: "cluster", wireEffect: "remove-add", recoveryLimitMs: 45_000 },
  { scenario: "topology_change", name: "endpoint_removed", clientKind: "cluster", wireEffect: "remove", recoveryLimitMs: 45_000 },
  { scenario: "topology_change", name: "endpoint_added", clientKind: "cluster", wireEffect: "add", recoveryLimitMs: 45_000 },
  { scenario: "topology_change", name: "slot_shuffle", clientKind: "cluster", wireEffect: "slot-shuffle", recoveryLimitMs: 45_000 },
  { scenario: "topology_change_standalone", name: "data_movement_conn_drop", clientKind: "standalone", wireEffect: "data_movement_conn_drop", recoveryLimitMs: 45_000 },
  { scenario: "topology_change_standalone", name: "data_movement_no_conn_drop", clientKind: "standalone", wireEffect: "data_movement_no_conn_drop", recoveryLimitMs: 45_000 },
  { scenario: "topology_change_standalone", name: "conn_drop", clientKind: "standalone", wireEffect: "conn_drop", recoveryLimitMs: 45_000 },
  { scenario: "topology_change_standalone", name: "dns_resolution_change", clientKind: "standalone", wireEffect: "dns_resolution_change", recoveryLimitMs: 60_000 },
  { scenario: "connection_failure", name: "connection_dropped", clientKind: "standalone", wireEffect: "proxy_failure", recoveryLimitMs: 30_000 },
  { scenario: "connection_failure", name: "connection_refused", clientKind: "standalone", wireEffect: "proxy_failure", recoveryLimitMs: 30_000 },
  { scenario: "connection_failure", name: "connection_timeout", clientKind: "standalone", wireEffect: "network_failure", recoveryLimitMs: 30_000 }
];

/** The type of client activity that runs while the fault occurs. */
export type WorkloadName = "regular" | "pubsub" | "blocking" | "mixed";

/**
 * The title of the test of one effect and one workload:
 * `"<workload> / <scenario> / <effect>"`. It does not depend on the environment.
 */
export function cellTitle(workload: WorkloadName, effect: Effect): string {
  return `${workload} / ${effect.scenario} / ${effect.name}`;
}

const EXPECTED_ERRORS = [
  SocketClosedUnexpectedlyError,
  ConnectionTimeoutError,
  SocketTimeoutError,
  TimeoutError,
  ClientOfflineError,
  AbortError
];
const EXPECTED_CODES = ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "ENOTFOUND"];
const EXPECTED_CLUSTER_REPLIES = /^(MOVED|ASK|CLUSTERDOWN|LOADING|TRYAGAIN)\b/;
// The server ends a blocked command with this reply when it moves the data.
const EXPECTED_REPLIES = /^UNBLOCKED\b/;

/**
 * Tells whether a client may report `error` while a fault is active. Redirect
 * and cluster-state errors are expected from a cluster client only, and so is
 * the error of a command queued on a node that left the cluster.
 */
export function isExpectedError(error: unknown, clientKind: ClientKind): boolean {
  if (EXPECTED_ERRORS.some(type => error instanceof type)) return true;
  if (errorCodes(error).some(code => EXPECTED_CODES.includes(code))) return true;
  if (error instanceof ErrorReply && EXPECTED_REPLIES.test(error.message)) return true;
  return clientKind === "cluster" && (
    error instanceof MaxCommandRedirectionsError ||
    error instanceof DisconnectsClientError ||
    (error instanceof ErrorReply && EXPECTED_CLUSTER_REPLIES.test(error.message))
  );
}

/**
 * Asserts that the client saw `effect`, from what it reported up to the "after" snapshot.
 * @throws {AssertionError} When the effect is not visible in `observation`
 */
export function assertEffectOccurred(effect: Effect, observation: Observation): void {
  const { masterAddresses, slotOwners, resolvedAddresses, reconnects, errors } = observation;
  const not = `effect "${effect.name}" did not occur`;
  switch (effect.name) {
    case "endpoint_removed_added":
    case "endpoint_removed":
    case "endpoint_added":
      assert.notDeepEqual(masterAddresses.after, masterAddresses.before, `${not}: same master addresses`);
      break;
    case "slot_shuffle":
      assert.deepEqual(masterAddresses.after, masterAddresses.before, `${not}: the master addresses changed`);
      assert.notDeepEqual(slotOwners.after, slotOwners.before, `${not}: no slot has a new owner`);
      break;
    case "data_movement_conn_drop":
    case "conn_drop":
    case "connection_dropped":
      assert.ok(reconnects > 0, `${not}: the client did not reconnect`);
      break;
    case "data_movement_no_conn_drop":
      // The root client only: the server closes a subscribed or blocked
      // connection when it moves the data, also in this effect.
      assert.equal(observation.rootReconnects, 0, `${not}: the client reconnected`);
      break;
    case "dns_resolution_change":
      assert.notDeepEqual(resolvedAddresses.after, resolvedAddresses.before, `${not}: same resolved addresses`);
      break;
    case "connection_refused":
      assert.ok(
        errors.some(({ error }) => errorCodes(error).includes("ECONNREFUSED")),
        `${not}: no connection was refused`
      );
      break;
    case "connection_timeout":
      assert.ok(
        errors.some(({ error }) => error instanceof TimeoutError || error instanceof SocketTimeoutError),
        `${not}: no command or socket timed out`
      );
      break;
    default:
      assert.fail(`no check for effect "${effect.name}"`);
  }
}

const FIRST_CONNECT_LIMIT_MS = 30_000;
const EFFECT_VISIBLE_LIMIT_MS = 15_000;

/**
 * Registers one suite with one test per entry of {@link EFFECTS}. Each test
 * creates a database, runs the workload on a client with maintenance
 * notifications off, causes the fault, and asserts that the effect occurred,
 * that the workload recovered within the limit of the effect, and that the
 * client reported only expected errors. The test removes its database, also
 * when it fails.
 *
 * A test is pending when the fault injector offers no trigger for its effect,
 * or when the effect names a known failure. An unreachable fault injector fails
 * the `before` hook with an `ENVIRONMENT:` message.
 * @param workloadName The workload name in the test titles
 * @param createWorkload Creates the workload of one test
 */
export function defineColumn(
  workloadName: WorkloadName,
  createWorkload: (observation: Observation) => Workload
): void {
  describe(`resiliency without maintenance notifications: ${workloadName}`, function () {
    this.timeout(600_000);

    before(preflight);

    for (const effect of EFFECTS) {
      it(cellTitle(workloadName, effect), async function () {
        if (effect.knownFailure) {
          console.log(`pending, known failure: ${effect.knownFailure}`);
          return this.skip();
        }

        const environment = await provision(effect);
        if (typeof environment === "string") {
          console.log(`pending, ${environment}`);
          return this.skip();
        }
        console.log(`trigger: ${environment.trigger}`);

        let client: ScenarioClient | undefined;
        let observation: Observation | undefined;
        let workload: Workload | undefined;
        try {
          client = createScenarioClient(environment, effect.clientKind);
          observation = new Observation(client, environment.connection.host);
          try {
            // No fault is active yet, so a failed connect is a fault of the environment.
            await within(Date.now() + FIRST_CONNECT_LIMIT_MS, client.connect(), "connect timed out");
          } catch (cause) {
            throw new EnvironmentError("the first connect to the new database failed", { cause });
          }

          workload = createWorkload(observation);
          await workload.start(client);
          // Only the effects that check the topology read it: a fault can make
          // the read fail, for example a network block stops the name server.
          const readsTopology = effect.clientKind === "cluster" || effect.name === "dns_resolution_change";
          if (readsTopology) await observation.snapshot("before");

          await environment.inject();
          // The fault injector reports the end of its action, which can be
          // before the client or the name server shows the effect.
          for (const giveUpAt = Date.now() + EFFECT_VISIBLE_LIMIT_MS; ; await sleep(500)) {
            try {
              if (readsTopology) await observation.snapshot("after");
              assertEffectOccurred(effect, observation);
              break;
            } catch (error) {
              if (Date.now() > giveUpAt) throw error;
            }
          }

          await environment.restore();
          const faultEndedAt = Date.now();
          const deadline = faultEndedAt + effect.recoveryLimitMs;
          await workload.assertRecovered(deadline);
          console.log(
            `recovered in ${Date.now() - faultEndedAt} ms, reconnects: ${observation.reconnects}` +
            ` (root client: ${observation.rootReconnects})`
          );
          await workload.settle(deadline);

          const unexpected = observation.errors
            .map(({ error }) => error)
            .filter(error => !isExpectedError(error, effect.clientKind));
          assert.deepEqual(unexpected, [], "the client reported unexpected errors");
          assert.equal(observation.maintenanceEvents, 0, "the client received maintenance notifications");
        } finally {
          console.log("errors:", countByName(observation?.errors.map(({ error }) => error) ?? []));
          try {
            await workload?.stop();
            if (client?.isOpen) client.destroy();
            observation?.close();
          } finally {
            await environment.teardown();
          }
        }
      });
    }
  });
}

function countByName(errors: Array<unknown>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const error of errors) {
    const name = error instanceof Error ? `${error.constructor.name}: ${error.message}` : String(error);
    counts[name] = (counts[name] ?? 0) + 1;
  }
  return counts;
}

function errorCodes(error: unknown): Array<string> {
  const { code, errors = [] } = (error ?? {}) as { code?: string; errors?: Array<{ code?: string }> };
  return [code, ...errors.map(nested => nested?.code)].filter((nested): nested is string => nested !== undefined);
}
