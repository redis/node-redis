/**
 * Compile-time regression: XADD's TRIM.limit is only accepted by the server
 * together with the approximate modifier ("syntax error, LIMIT cannot be used
 * without the special ~ option", t_stream.c), so the TRIM options type must not
 * allow limit without strategyModifier '~'.
 *
 * Lives outside `lib/` so it is not picked up by the production build /
 * typedoc. Checked with `npm run test:types -w @redis/client`.
 */
import { XAddOptions } from '../lib/commands/XADD';
import { STREAM_DELETION_POLICY } from '../lib/commands/common-stream.types';

type XAddTrimOptions = NonNullable<XAddOptions['TRIM']>;

export function xaddTrimLimitRequiresApproximateModifier(): void {
    // @ts-expect-error limit requires strategyModifier '~'
    const withoutModifier: XAddTrimOptions = { strategy: 'MAXLEN', threshold: 1000, limit: 10 };

    // @ts-expect-error limit requires strategyModifier '~'
    const withExactModifier: XAddTrimOptions = { strategy: 'MAXLEN', strategyModifier: '=', threshold: 1000, limit: 0 };

    // @ts-expect-error limit requires strategyModifier '~', also next to a policy
    const withPolicy: XAddTrimOptions = { strategy: 'MINID', threshold: 1000, limit: 10, policy: STREAM_DELETION_POLICY.KEEPREF };

    const approximate: XAddTrimOptions = { strategy: 'MAXLEN', strategyModifier: '~', threshold: 1000, limit: 10 };
    const exact: XAddTrimOptions = { strategy: 'MINID', strategyModifier: '=', threshold: 1000, policy: STREAM_DELETION_POLICY.DELREF };

    console.log(withoutModifier, withExactModifier, withPolicy, approximate, exact);
}
