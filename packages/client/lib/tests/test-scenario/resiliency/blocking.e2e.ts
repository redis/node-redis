/**
 * Resiliency of the blocking workload on Redis Enterprise, with maintenance
 * notifications off. One test per failure effect.
 *
 * To run:
 *
 *   RE_FAULT_INJECTOR_URL=http://127.0.0.1:20324 \
 *   npx mocha -r tsx packages/client/lib/tests/test-scenario/resiliency/blocking.e2e.ts
 *
 * One scenario or effect: add --grep "/ connection_failure /" or --grep "/ conn_drop$"
 *
 * Environment variables:
 *   - RE_FAULT_INJECTOR_URL : URL of the fault injector service (required)
 */
import { defineColumn } from "./matrix";
import { blocking } from "./workloads";

defineColumn("blocking", blocking);
