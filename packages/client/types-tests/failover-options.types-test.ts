/**
 * Compile-time regression: the server only accepts ABORT as the sole argument
 * of FAILOVER ("ERR syntax error" otherwise, it is handled before the generic
 * option parser, failoverCommand in replication.c) and FORCE only together
 * with a TIMEOUT ("FAILOVER with force option requires both a timeout and
 * target HOST and IP"), so the FAILOVER options types must reject those
 * combinations.
 *
 * Lives outside `lib/` so it is not picked up by the production build /
 * typedoc. Checked with `npm run test:types -w @redis/client`.
 */
import { FailoverOptions } from '../lib/commands/FAILOVER';

export function failoverAbortMustBeTheOnlyOption(): void {
    // @ts-expect-error ABORT cannot be combined with TIMEOUT
    const withTimeout: FailoverOptions = { ABORT: true, TIMEOUT: 1 };

    // @ts-expect-error ABORT cannot be combined with TO
    const withTo: FailoverOptions = { ABORT: true, TO: { host: 'host', port: 6379 } };

    const abort: FailoverOptions = { ABORT: true };

    console.log(withTimeout, withTo, abort);
}

export function failoverForceRequiresTimeout(): void {
    // @ts-expect-error FORCE requires TIMEOUT
    const withoutTimeout: FailoverOptions = { TO: { host: 'host', port: 6379, FORCE: true } };

    const withTimeout: FailoverOptions = { TO: { host: 'host', port: 6379, FORCE: true }, TIMEOUT: 1 };

    console.log(withoutTimeout, withTimeout);
}

export function failoverValidCombinations(): void {
    const bare: FailoverOptions | undefined = undefined;
    const timeoutOnly: FailoverOptions = { TIMEOUT: 1 };
    const toOnly: FailoverOptions = { TO: { host: 'host', port: 6379 } };
    const toWithTimeout: FailoverOptions = { TO: { host: 'host', port: 6379 }, TIMEOUT: 1 };

    console.log(bare, timeoutOnly, toOnly, toWithTimeout);
}
