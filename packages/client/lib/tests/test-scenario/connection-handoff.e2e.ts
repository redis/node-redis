import { FaultInjectorClient } from "./fault-injector-client";
import {
  createTestClient,
  getDatabaseConfig,
  getDatabaseConfigFromEnv,
  getEnvConfig,
  RedisConnectionConfig,
} from "./test-scenario.util";
import { createClient, RedisClientOptions } from "../../..";
import { before } from "mocha";
import assert from "node:assert";
import diagnostics_channel from "node:diagnostics_channel";

/**
 * Counts the client's handoffs and connection closes, from the diagnostics channels.
 * @param client - The Redis client instance
 * @returns The counts, a promise for the first handoff, and a stop function
 */
const recordHandoffs = (client: { _clientId: string }) => {
  const counts = { handoffs: 0, closed: 0 };
  let onFirstHandoff!: () => void;
  const handedOff = new Promise<void>((resolve) => (onFirstHandoff = resolve));
  const onHandoff = (message: unknown) => {
    if ((message as { clientId: string }).clientId !== client._clientId) return;
    counts.handoffs++;
    onFirstHandoff();
  };
  const onClosed = (message: unknown) => {
    if ((message as { clientId: string }).clientId !== client._clientId) return;
    counts.closed++;
  };
  diagnostics_channel.subscribe("node-redis:connection:handoff", onHandoff);
  diagnostics_channel.subscribe("node-redis:connection:closed", onClosed);

  return {
    counts,
    handedOff,
    stop() {
      diagnostics_channel.unsubscribe("node-redis:connection:handoff", onHandoff);
      diagnostics_channel.unsubscribe("node-redis:connection:closed", onClosed);
    },
  };
};

describe("Connection Handoff", () => {
  let clientConfig: RedisConnectionConfig;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- any modules, functions, scripts and RESP
  let client: ReturnType<typeof createClient<any, any, any, any>>;
  let faultInjectorClient: FaultInjectorClient;
  let recorder: ReturnType<typeof recordHandoffs>;

  before(() => {
    const envConfig = getEnvConfig();
    const redisConfig = getDatabaseConfigFromEnv(
      envConfig.redisEndpointsConfigPath
    );

    faultInjectorClient = new FaultInjectorClient(envConfig.faultInjectorUrl);
    clientConfig = getDatabaseConfig(redisConfig);
  });

  afterEach(async () => {
    recorder?.stop();
    if (client && client.isOpen) {
      await client.flushAll();
      client.destroy();
    }
  });

  describe("New Connection Establishment & Traffic Resumption", () => {
    const cases: Array<{
      name: string;
      clientOptions: Partial<RedisClientOptions>;
    }> = [
      {
        name: "default options",
        clientOptions: {},
      },
      {
        name: "external-ip",
        clientOptions: {
          maintEndpointType: "external-ip",
        },
      },
      {
        name: "external-fqdn",
        clientOptions: {
          maintEndpointType: "external-fqdn",
        },
      },
      {
        name: "auto",
        clientOptions: {
          maintEndpointType: "auto",
        },
      },
      {
        name: "none",
        clientOptions: {
          maintEndpointType: "none",
        },
      },
    ];

    for (const { name, clientOptions } of cases) {
      it(`should establish new connection and resume traffic afterwards - ${name}`, async () => {
        client = await createTestClient(clientConfig, clientOptions);

        recorder = recordHandoffs(client);

        // PART 1 Establish initial connection
        const { action_id: lowTimeoutBindAndMigrateActionId } =
          await faultInjectorClient.migrateAndBindAction({
            bdbId: clientConfig.bdbId,
            clusterIndex: 0,
          });

        await faultInjectorClient.waitForAction(
          lowTimeoutBindAndMigrateActionId
        );

        await recorder.handedOff;

        assert.strictEqual(recorder.counts.handoffs, 1);

        // PART 2 Verify traffic resumption
        const currentTime = Date.now().toString();
        await client.set("key", currentTime);
        const result = await client.get("key");

        assert.strictEqual(result, currentTime);
      });
    }
  });

  describe("TLS Connection Handoff", () => {
    it.skip("TODO receiveMessagesWithTLSEnabledTest", async () => {
      //
    });
    it.skip("TODO connectionHandoffWithStaticInternalNameTest", async () => {
      //
    });
    it.skip("TODO connectionHandoffWithStaticExternalNameTest", async () => {
      //
    });
  });

  describe("Connection Cleanup", () => {
    it("should shut down old connection", async () => {
      client = await createTestClient(clientConfig);
      recorder = recordHandoffs(client);

      const { action_id: lowTimeoutBindAndMigrateActionId } =
        await faultInjectorClient.migrateAndBindAction({
          bdbId: clientConfig.bdbId,
          clusterIndex: 0,
        });

      await faultInjectorClient.waitForAction(lowTimeoutBindAndMigrateActionId);

      await recorder.handedOff;

      // the old connection closes once, at the switch
      assert.equal(recorder.counts.closed, 1);
    });
  });
});
