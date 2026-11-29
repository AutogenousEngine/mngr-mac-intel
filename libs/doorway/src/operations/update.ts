import { closeSync, fstatSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { DoorwayError } from '../errors.js';
import type { Logger } from '../logging.js';
import { ensureOwnerOnlyDirectory, writeFileAtomically } from '../machine/files.js';
import { isJsonObject, memberOf, parseJson, type JsonObject, type JsonValue } from '../policy/json.js';
import { SerialQueue } from '../serialQueue.js';
import { requireKnownMembers, requireText } from './body.js';
import type { UpdateHost } from './host.js';
import { OperationRefusal } from './refusal.js';
import type { Operation, OperationCall } from './route.js';
import {
  UPDATE_CHANNELS,
  UPDATE_VERSION_PATTERN,
  type MachineUpdate,
  type MachineUpdateRun,
  type UpdateActivity,
  type UpdateAnswer,
  type UpdateChannel,
} from './types.js';

/**
 * The update of a machine's own doorway, as its owner asks for it. The
 * design is specs/web-desktop-consolidation/phase_10_machine_update.md.
 *
 * The doorway installs nothing. A check and a run are each a unit of the
 * updater, which the package ships: the doorway writes what the unit is to
 * do into a file, starts the unit, and reads what the updater then writes
 * of itself.
 */

/** What the updater writes into its state directory, and the doorway reads. */
const STATE_FILENAME = 'state.json';
const UNFINISHED_FILENAME = 'unfinished';
const LOG_FILENAME = 'last.log';
/** What the doorway writes into the request directory, each of which systemd reads as its unit's environment. */
const CHECK_REQUEST_FILENAME = 'check.env';
const RUN_REQUEST_FILENAME = 'request.env';

const LOG_TAIL_LIMIT_BYTES = 8 * 1024;
const MILLISECONDS_PER_MINUTE = 60_000;
/** How long after it was started, or last taken up, a run that is still unfinished reads as stalled. */
const RUN_STALL_MILLISECONDS = 10 * MILLISECONDS_PER_MINUTE;
/** How long a state that says a check is running is believed, by when the state was written. */
const CHECK_BELIEVED_MILLISECONDS = 2 * MILLISECONDS_PER_MINUTE;
/** How long a run whose unit was started is shown as under way before the updater's state names it. */
const START_SHOWN_MILLISECONDS = 2 * MILLISECONDS_PER_MINUTE;

const FIRST_RUN_ACTIVITY: UpdateActivity = 'DOWNLOADING';
const RUN_ACTIVITIES: ReadonlySet<string> = new Set<UpdateActivity>([
  'DOWNLOADING',
  'INSTALLING',
  'VERIFYING',
  'ROLLING_BACK',
]);

/** One run, as the updater's state holds it. */
type UpdaterRun = Omit<MachineUpdateRun, 'log_tail'>;

/** The updater's state, without the version it says is installed: the doorway answers its own. */
interface UpdaterState {
  readonly channel: string | null;
  readonly candidate_version: string | null;
  readonly is_update_available: boolean;
  readonly checked_at: string | null;
  readonly check_failure: string | null;
  readonly activity: string;
  readonly last_run: UpdaterRun | null;
}

const NEVER_UPDATED: UpdaterState = {
  channel: null,
  candidate_version: null,
  is_update_available: false,
  checked_at: null,
  check_failure: null,
  activity: 'IDLE',
  last_run: null,
};

/** The state file holds JSON that is not a state. */
class UnreadableStateError extends DoorwayError {}

function isText(value: JsonValue | undefined): value is string {
  return typeof value === 'string';
}

function isTextOrNull(value: JsonValue | undefined): value is string | null {
  return value === null || typeof value === 'string';
}

function isFlag(value: JsonValue | undefined): value is boolean {
  return typeof value === 'boolean';
}

function requireMember<T extends JsonValue>(
  object: JsonObject,
  key: string,
  isExpected: (value: JsonValue | undefined) => value is T
): T {
  const value = memberOf(object, key);
  if (!isExpected(value)) {
    throw new UnreadableStateError(`its ${key} is not what an updater writes`);
  }
  return value;
}

function runOf(value: JsonValue | undefined): UpdaterRun | null {
  if (value === null) {
    return null;
  }
  if (!isJsonObject(value)) {
    throw new UnreadableStateError('its last_run is neither a run nor null');
  }
  return {
    target_version: requireMember(value, 'target_version', isText),
    from_version: requireMember(value, 'from_version', isText),
    channel: requireMember(value, 'channel', isText),
    started_at: requireMember(value, 'started_at', isText),
    finished_at: requireMember(value, 'finished_at', isTextOrNull),
    outcome: requireMember(value, 'outcome', isTextOrNull),
    reason: requireMember(value, 'reason', isTextOrNull),
    is_way_back_kept: requireMember(value, 'is_way_back_kept', isFlag),
  };
}

/**
 * The state a text holds. A word is taken as it is, known or not: a later
 * updater may write one this build has no name for. Throws
 * `UnreadableStateError` and `SyntaxError` for a text that holds no state.
 */
function stateOf(text: string): UpdaterState {
  const parsed = parseJson(text);
  if (!isJsonObject(parsed)) {
    throw new UnreadableStateError('it is not one JSON object');
  }
  return {
    channel: requireMember(parsed, 'channel', isTextOrNull),
    candidate_version: requireMember(parsed, 'candidate_version', isTextOrNull),
    is_update_available: requireMember(parsed, 'is_update_available', isFlag),
    checked_at: requireMember(parsed, 'checked_at', isTextOrNull),
    check_failure: requireMember(parsed, 'check_failure', isTextOrNull),
    activity: requireMember(parsed, 'activity', isText),
    last_run: runOf(memberOf(parsed, 'last_run')),
  };
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

/** When a file was last written, or null for one that is not there. */
function readWrittenAtMilliseconds(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch (error) {
    if (isMissingFile(error)) {
      return null;
    }
    throw error;
  }
}

/** The end of a file's text, at most `limitBytes` of it, and nothing for a file that is not there. */
function readTail(path: string, limitBytes: number): string {
  let descriptor: number;
  try {
    descriptor = openSync(path, 'r');
  } catch (error) {
    if (isMissingFile(error)) {
      return '';
    }
    throw error;
  }
  try {
    const sizeBytes = fstatSync(descriptor).size;
    const buffer = Buffer.alloc(Math.min(sizeBytes, limitBytes));
    const readBytes = readSync(descriptor, buffer, 0, buffer.length, sizeBytes - buffer.length);
    let start = 0;
    if (sizeBytes > buffer.length) {
      // The cut may fall inside a character, whose last bytes alone are no text.
      while (start < readBytes && ((buffer[start] ?? 0) & 0xc0) === 0x80) {
        start += 1;
      }
    }
    return buffer.subarray(start, readBytes).toString('utf-8');
  } finally {
    closeSync(descriptor);
  }
}

/** A time as the updater writes one: ISO 8601 in UTC, to the second. */
function timeTextOf(milliseconds: number): string {
  return new Date(milliseconds).toISOString().replace(/\.[0-9]{3}Z$/, 'Z');
}

/**
 * A run's unit this doorway started, kept for as long as the updater's state
 * does not yet say what the doorway knows: the unit is started without
 * waiting for it, so the state names the run only some moments later.
 */
interface StartedRun {
  readonly channel: UpdateChannel;
  readonly version: string;
  readonly startedAtMilliseconds: number;
  /** `started_at` of the run the state named when the unit was started, or null when it named none. */
  readonly startOfRunBefore: string | null;
  /** Whether the unit was started to take up a run that had stalled, which the state names already. */
  readonly isResumed: boolean;
}

/** A run that is under way, as far as the machine's files and this doorway's own starts say. */
interface RunUnderWay {
  /** The version it installs, or null when nothing says which. */
  readonly version: string | null;
  /** The channel it was started with, or null when nothing says which. */
  readonly channel: string | null;
  readonly isStalled: boolean;
}

interface UpdateLook {
  readonly update: MachineUpdate;
  readonly runUnderWay: RunUnderWay | null;
  /** `started_at` of the run the updater's state names, or null when it names none. */
  readonly startOfNamedRun: string | null;
}

class MachineUpdater {
  private readonly host: UpdateHost;
  private readonly logger: Logger;
  /** The turns of the starts: two that arrive together decide one after the other. */
  private readonly starts = new SerialQueue();
  private startedRun: StartedRun | null = null;
  private unreadableStateText: string | null = null;

  constructor(host: UpdateHost, logger: Logger) {
    this.host = host;
    this.logger = logger;
  }

  read(): MachineUpdate {
    return this.look(Date.now()).update;
  }

  /**
   * Have the machine read its channel, which is the one thing here that
   * reaches a network, and answer what it then holds. A check that outlasts
   * the wait goes on, and the next read answers what it came to.
   */
  async check(channel: UpdateChannel): Promise<UpdateAnswer> {
    this.writeRequest(CHECK_REQUEST_FILENAME, [`DOORWAY_UPDATE_CHANNEL=${channel}`]);
    const end = await this.host.units.runCheck();
    const { update } = this.look(Date.now());
    // A run that is under way is what the machine is doing, whatever became of the check.
    const isStillChecking = end === 'STILL_RUNNING' && update.activity === 'IDLE';
    return { update: isStillChecking ? { ...update, activity: 'CHECKING' } : update };
  }

  /**
   * Start the run that installs `version`, unless one is under way or the
   * version is the one installed. A second start for the version a run is
   * under way for answers as the first did and starts nothing, so a start may
   * be delivered twice. A stalled run is taken up again by a start for its
   * version, which the updater carries on from where it stopped. The updater
   * carries on only the request a run was started with, so that start is
   * written with the run's own channel, whichever one the caller named. A
   * stalled run that nothing names the version of is no run to wait for: any
   * start takes its place.
   */
  start(channel: UpdateChannel, version: string): Promise<UpdateAnswer> {
    return this.starts.run(async () => {
      const nowMilliseconds = Date.now();
      const { update, runUnderWay, startOfNamedRun } = this.look(nowMilliseconds);
      const isUnderWayForVersion = runUnderWay !== null && runUnderWay.version === version;
      if (isUnderWayForVersion && !runUnderWay.isStalled) {
        return { update };
      }
      if (!isUnderWayForVersion) {
        if (version === this.host.packageVersion) {
          return { update };
        }
        if (runUnderWay !== null && !(runUnderWay.isStalled && runUnderWay.version === null)) {
          throw new OperationRefusal(
            'UPDATE_IN_PROGRESS',
            runUnderWay.version === null
              ? 'The machine is in the middle of an update, which another does not replace.'
              : `The machine is in the middle of an update to ${runUnderWay.version}, which another does not replace.`
          );
        }
      }
      const requestChannel = isUnderWayForVersion ? (channelNamed(runUnderWay.channel) ?? channel) : channel;
      this.writeRequest(RUN_REQUEST_FILENAME, [
        `DOORWAY_UPDATE_CHANNEL=${requestChannel}`,
        `DOORWAY_UPDATE_VERSION=${version}`,
      ]);
      await this.host.units.startRun();
      this.startedRun = {
        channel: requestChannel,
        version,
        startedAtMilliseconds: nowMilliseconds,
        startOfRunBefore: startOfNamedRun,
        isResumed: isUnderWayForVersion,
      };
      return { update: this.look(Date.now()).update };
    });
  }

  /** Publish what a unit is to do, whole, where only root reads it. Each line was held to its pattern by the caller. */
  private writeRequest(filename: string, lines: readonly string[]): void {
    ensureOwnerOnlyDirectory(this.host.requestDirectory);
    writeFileAtomically(join(this.host.requestDirectory, filename), `${lines.join('\n')}\n`);
  }

  /**
   * The updater's state and when it was written, or null on a machine that
   * has none. A file that holds no state is answered as none: the next check
   * writes one.
   */
  private readState(): { readonly state: UpdaterState; readonly writtenAtMilliseconds: number } | null {
    const path = join(this.host.stateDirectory, STATE_FILENAME);
    let text: string;
    let writtenAtMilliseconds: number;
    try {
      text = readFileSync(path, 'utf-8');
      writtenAtMilliseconds = statSync(path).mtimeMs;
    } catch (error) {
      if (isMissingFile(error)) {
        return null;
      }
      throw error;
    }
    try {
      return { state: stateOf(text), writtenAtMilliseconds };
    } catch (error) {
      if (!(error instanceof UnreadableStateError || error instanceof SyntaxError)) {
        throw error;
      }
      // A client reads the state every few seconds while it shows it, so one that cannot be read is reported once.
      if (this.unreadableStateText !== text) {
        this.unreadableStateText = text;
        this.logger.warning(
          `The state of the doorway's updater at ${path} cannot be read, and is answered as none: ` +
            (error instanceof UnreadableStateError ? error.message : 'it is not JSON')
        );
      }
      return null;
    }
  }

  /**
   * The start this doorway still knows more of than the updater's state
   * says, or null. A run that was started is shown until the state names a
   * run other than the one it named before, and one that was taken up again
   * is remembered until it ends. Each is forgotten after a while whatever the
   * state says, so that a unit that never ran is not shown as a run for good.
   */
  private heldStart(
    startOfNamedRun: string | null,
    isRunUnfinished: boolean,
    nowMilliseconds: number
  ): StartedRun | null {
    const started = this.startedRun;
    if (started === null) {
      return null;
    }
    const heldMilliseconds = nowMilliseconds - started.startedAtMilliseconds;
    const isHeld = started.isResumed
      ? isRunUnfinished && heldMilliseconds <= RUN_STALL_MILLISECONDS
      : startOfNamedRun === started.startOfRunBefore && heldMilliseconds <= START_SHOWN_MILLISECONDS;
    if (!isHeld) {
      this.startedRun = null;
      return null;
    }
    return started;
  }

  /**
   * What the machine holds of its doorway's update at `nowMilliseconds`. The
   * updater's own word for what it is doing is believed only as far as the
   * machine bears it out: a run is under way exactly while its mark is
   * there and the state records no outcome of its last run, whatever a state
   * says that an updater did not live to correct. The updater records a
   * run's outcome before it removes the run's mark, so a mark beside an
   * outcome is one of a run that ended, which an updater did not live to
   * remove.
   *
   * A run that is under way and that nothing has moved for a while has
   * stalled. The updater writes the mark again each time it takes a run up,
   * as after a boot, and keeps the time the run first started, so a run is as
   * old as the latest of that time, its mark, and this doorway's own start of
   * its unit. A run the state names no start of is as old as its mark.
   */
  private look(nowMilliseconds: number): UpdateLook {
    const kept = this.readState();
    const state = kept?.state ?? NEVER_UPDATED;
    const hasLastRunEnded = state.last_run !== null && state.last_run.outcome !== null;
    const markedAtMilliseconds = hasLastRunEnded
      ? null
      : readWrittenAtMilliseconds(join(this.host.stateDirectory, UNFINISHED_FILENAME));
    const isRunUnfinished = markedAtMilliseconds !== null;
    const startOfNamedRun = state.last_run?.started_at ?? null;
    const held = this.heldStart(startOfNamedRun, isRunUnfinished, nowMilliseconds);
    const installedVersion = this.host.packageVersion;
    const checked = {
      installed_version: installedVersion,
      channel: state.channel,
      candidate_version: state.candidate_version,
      is_update_available:
        state.is_update_available && state.candidate_version !== null && state.candidate_version !== installedVersion,
      checked_at: state.checked_at,
      check_failure: state.check_failure,
    };

    if (held !== null && !held.isResumed) {
      return {
        update: {
          ...checked,
          activity: FIRST_RUN_ACTIVITY,
          last_run: {
            target_version: held.version,
            from_version: installedVersion,
            channel: held.channel,
            started_at: timeTextOf(held.startedAtMilliseconds),
            finished_at: null,
            outcome: null,
            reason: null,
            is_way_back_kept: false,
            log_tail: '',
          },
        },
        runUnderWay: { version: held.version, channel: held.channel, isStalled: false },
        startOfNamedRun,
      };
    }

    let activity = state.activity;
    if (markedAtMilliseconds !== null) {
      const startedAtMilliseconds = startOfNamedRun === null ? Number.NaN : Date.parse(startOfNamedRun);
      const lastMovedAtMilliseconds = Number.isNaN(startedAtMilliseconds)
        ? markedAtMilliseconds
        : Math.max(startedAtMilliseconds, markedAtMilliseconds);
      if (held === null && nowMilliseconds - lastMovedAtMilliseconds > RUN_STALL_MILLISECONDS) {
        activity = 'STALLED';
      }
    } else if (RUN_ACTIVITIES.has(activity)) {
      activity = 'IDLE';
    } else if (
      activity === 'CHECKING' &&
      kept !== null &&
      nowMilliseconds - kept.writtenAtMilliseconds > CHECK_BELIEVED_MILLISECONDS
    ) {
      activity = 'IDLE';
    }
    return {
      update: {
        ...checked,
        activity,
        last_run:
          state.last_run === null
            ? null
            : {
                ...state.last_run,
                log_tail: readTail(join(this.host.stateDirectory, LOG_FILENAME), LOG_TAIL_LIMIT_BYTES),
              },
      },
      runUnderWay: isRunUnfinished
        ? {
            version: state.last_run?.target_version ?? null,
            channel: state.last_run?.channel ?? null,
            isStalled: activity === 'STALLED',
          }
        : null,
      startOfNamedRun,
    };
  }
}

/** The channel a word names, or nothing for a word that names none. */
function channelNamed(named: string | null): UpdateChannel | undefined {
  return UPDATE_CHANNELS.find((candidate) => candidate === named);
}

function readChannel(call: OperationCall): UpdateChannel {
  const channel = channelNamed(requireText(call.body, 'channel'));
  if (channel === undefined) {
    throw new OperationRefusal('BAD_REQUEST', `The body's channel must be one of ${UPDATE_CHANNELS.join(', ')}.`);
  }
  return channel;
}

function readVersion(call: OperationCall): string {
  const version = requireText(call.body, 'version');
  if (!UPDATE_VERSION_PATTERN.test(version)) {
    throw new OperationRefusal(
      'BAD_REQUEST',
      "The body's version must be a digit followed by at most 63 letters, digits, '.', '+', '~' and '-'."
    );
  }
  return version;
}

/**
 * The operations over the update of a machine's own doorway. A check and a
 * start change nothing the machine's turns guard, and a check waits on a
 * network, so neither takes a turn among them.
 */
export function updateOperations(host: UpdateHost, logger: Logger): readonly Operation[] {
  const updater = new MachineUpdater(host, logger);
  return [
    {
      name: 'update',
      method: 'GET',
      turn: 'NONE',
      handle: () => Promise.resolve(updater.read()),
    },
    {
      name: 'update.check',
      method: 'POST',
      turn: 'OWN',
      handle: (call) => {
        requireKnownMembers(call.body, ['channel']);
        return updater.check(readChannel(call));
      },
    },
    {
      name: 'update.start',
      method: 'POST',
      turn: 'OWN',
      handle: (call) => {
        requireKnownMembers(call.body, ['channel', 'version']);
        return updater.start(readChannel(call), readVersion(call));
      },
    },
  ];
}
