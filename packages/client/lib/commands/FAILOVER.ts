import { CommandParser } from '../client/parser';
import { SimpleStringReply, Command } from '../RESP/types';

/**
 * Options for the FAILOVER command
 *
 * The server only accepts `ABORT` as the sole argument of `FAILOVER` and
 * `FORCE` together with a `TIMEOUT`, so the options are split into variants
 * that reject the combinations the server refuses.
 */
export type FailoverOptions = FailoverTargetOptions | FailoverForceOptions | FailoverAbortOptions;

/**
 * Starts a coordinated failover to any connected replica or a specific target.
 * `FORCE` is not allowed here: the server only accepts it together with a
 * `TIMEOUT` ("FAILOVER with force option requires both a timeout and target
 * HOST and IP"), see {@link FailoverForceOptions}.
 */
export interface FailoverTargetOptions {
  TO?: {
    host: string;
    port: number;
    /**
     * The server only accepts FORCE together with a `TIMEOUT`, see
     * {@link FailoverForceOptions}.
     */
    FORCE?: never;
  };
  /**
   * The server only accepts ABORT as the sole argument of FAILOVER ("ERR
   * syntax error" otherwise), see {@link FailoverAbortOptions}.
   */
  ABORT?: never;
  TIMEOUT?: number;
}

/**
 * Starts a coordinated failover forcing the target replica to fail over
 * without waiting for the primary's replication stream to be consumed. The
 * server only accepts `FORCE` together with a `TIMEOUT` ("FAILOVER with force
 * option requires both a timeout and target HOST and IP"), so `TIMEOUT` is
 * required.
 */
export interface FailoverForceOptions {
  TO: {
    host: string;
    port: number;
    FORCE: true;
  };
  /**
   * The server only accepts ABORT as the sole argument of FAILOVER ("ERR
   * syntax error" otherwise), see {@link FailoverAbortOptions}.
   */
  ABORT?: never;
  TIMEOUT: number;
}

/**
 * Aborts an ongoing failover. The server only accepts ABORT as the sole
 * argument of FAILOVER ("ERR syntax error" otherwise), so it cannot be
 * combined with any other option.
 */
export interface FailoverAbortOptions {
  ABORT: true;
  TO?: never;
  TIMEOUT?: never;
}

export default {
  parseCommand(parser: CommandParser, options?: FailoverOptions) {
    parser.push('FAILOVER');

    if (options?.TO) {
      parser.push('TO', options.TO.host, options.TO.port.toString());

      if (options.TO.FORCE) {
        parser.push('FORCE');
      }
    }

    if (options?.ABORT) {
      parser.push('ABORT');
    }

    if (options?.TIMEOUT) {
      parser.push('TIMEOUT', options.TIMEOUT.toString());
    }
  },
  transformReply: undefined as unknown as () => SimpleStringReply
} as const satisfies Command;
