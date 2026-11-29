import { execFile } from 'node:child_process';

import { DoorwayError } from '../errors.js';
import type { Logger } from '../logging.js';

/**
 * The one place the doorway's own source starts a process: `systemctl`, to
 * start one of the updater's two units. Each is started with an argument
 * list written here, by a program at a path the doorway was configured with,
 * and with no shell. Nothing of a request reaches either list: what a run is
 * to do is in a file the unit reads (see operations/update.ts).
 */

const CHECK_ARGUMENTS = ['start', 'imbue-doorway-update-check.service'] as const;
const RUN_ARGUMENTS = ['start', '--no-block', 'imbue-doorway-update.service'] as const;

// `--no-block` has systemctl answer once the unit's start is queued, so this bounds a systemd that does not answer.
const QUEUE_TIMEOUT_MILLISECONDS = 10_000;
// What systemctl says of a unit it could not start is a line or two.
const OUTPUT_LIMIT_BYTES = 64 * 1024;
// systemctl needs nothing of the doorway's own environment, and is handed none of it.
const SYSTEMCTL_ENVIRONMENT = { PATH: '/usr/sbin:/usr/bin:/sbin:/bin' } as const;

/** A unit of the updater could not be started. */
export class UpdaterUnitError extends DoorwayError {}

/** The updater's units, as the operations that start them see them. */
export interface UpdaterUnits {
  /**
   * Start the unit that reads the machine's channel, and wait for the check
   * to end. Resolves to `STILL_RUNNING` for a check that outlasts the wait,
   * which goes on without it.
   */
  runCheck(): Promise<'ENDED' | 'STILL_RUNNING'>;
  /** Start the unit that installs an update, without waiting for the run. */
  startRun(): Promise<void>;
}

type SystemctlEnd =
  | { readonly kind: 'EXITED'; readonly exitCode: number; readonly said: string }
  | { readonly kind: 'TIMED_OUT' };

/** Run systemctl with one of the two argument lists. Rejects when the program could not be run at all. */
function runSystemctl(
  systemctlPath: string,
  systemctlArguments: readonly string[],
  timeoutMilliseconds: number
): Promise<SystemctlEnd> {
  return new Promise((resolve, reject) => {
    execFile(
      systemctlPath,
      [...systemctlArguments],
      {
        timeout: timeoutMilliseconds,
        maxBuffer: OUTPUT_LIMIT_BYTES,
        env: SYSTEMCTL_ENVIRONMENT,
        shell: false,
        windowsHide: true,
      },
      (error, _standardOutput, standardError) => {
        if (error === null) {
          resolve({ kind: 'EXITED', exitCode: 0, said: standardError.trim() });
        } else if (typeof error.code === 'number') {
          resolve({ kind: 'EXITED', exitCode: error.code, said: standardError.trim() });
        } else if (error.killed === true && error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          resolve({ kind: 'TIMED_OUT' });
        } else {
          reject(new UpdaterUnitError(`${systemctlPath} could not be run: ${error.message}`));
        }
      }
    );
  });
}

/**
 * The updater's units as systemd runs them, started with the `systemctl` at
 * `systemctlPath`, which is absolute. A check is waited for
 * `checkWaitMilliseconds` at most.
 */
export function createSystemctlUpdaterUnits(
  systemctlPath: string,
  checkWaitMilliseconds: number,
  logger: Logger
): UpdaterUnits {
  return {
    runCheck: async () => {
      const end = await runSystemctl(systemctlPath, CHECK_ARGUMENTS, checkWaitMilliseconds);
      if (end.kind === 'TIMED_OUT') {
        // Only the wait was ended: the unit is systemd's, and goes on.
        return 'STILL_RUNNING';
      }
      if (end.exitCode !== 0) {
        // The updater ends a check it recorded with 0, whatever the check found. One that ended
        // otherwise may have recorded nothing, and the caller answers the state there is.
        logger.warning(
          `The unit that checks for an update of the doorway ended with ${String(end.exitCode)}: ${end.said}`
        );
      }
      return 'ENDED';
    },
    startRun: async () => {
      const end = await runSystemctl(systemctlPath, RUN_ARGUMENTS, QUEUE_TIMEOUT_MILLISECONDS);
      if (end.kind === 'TIMED_OUT') {
        throw new UpdaterUnitError('systemd did not take the start of the unit that updates the doorway.');
      }
      if (end.exitCode !== 0) {
        throw new UpdaterUnitError(
          `The unit that updates the doorway could not be started (${String(end.exitCode)}): ${end.said}`
        );
      }
    },
  };
}
