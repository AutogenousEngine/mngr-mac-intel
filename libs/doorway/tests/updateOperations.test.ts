import { existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readMachineConfiguration } from '../src/configuration.js';
import { createSystemctlUpdaterUnits, UpdaterUnitError } from '../src/machine/updaterUnits.js';
import type { MachineUpdate, UpdateAnswer } from '../src/operations/types.js';
import type { DoorwayStatus } from '../src/status.js';
import {
  createRecordingLogger,
  MACHINE_ENVIRONMENT,
  makeDesktopLayout,
  makeMachineLayout,
  makeTemporaryDirectory,
  sendDocument,
  sendOperation,
  setDesktopExtensionEnvironmentForTest,
  shellWaitFor,
  startDesktop,
  startMachine,
  writeMachineFile,
  writeStandInSystemctl,
  type MachineLayout,
  type OperationAnswer,
  type RecordingLogger,
  type StandInSystemctl,
  type UpdaterRunFile,
  type UpdaterStateFile,
} from './support.js';

/**
 * The update of a machine's own doorway: the three operations, each over a
 * stand-in for systemctl, and the health line. The updater's own files are
 * written by the test, as the updater would have left them.
 */

const CHECK_CALL = 'start imbue-doorway-update-check.service';
const RUN_CALL = 'start --no-block imbue-doorway-update.service';
const MINUTE_MILLISECONDS = 60_000;

function stateFile(overrides: Partial<UpdaterStateFile> = {}): UpdaterStateFile {
  return {
    channel: 'stable',
    installed_version: '0.0.0+vectors',
    candidate_version: '0.3.0',
    is_update_available: true,
    checked_at: '2026-12-01T10:15:00Z',
    check_failure: null,
    activity: 'IDLE',
    last_run: null,
    ...overrides,
  };
}

function runFile(overrides: Partial<UpdaterRunFile> = {}): UpdaterRunFile {
  return {
    target_version: '0.3.0',
    from_version: '0.0.0+vectors',
    channel: 'stable',
    started_at: new Date().toISOString(),
    finished_at: null,
    outcome: null,
    reason: null,
    is_way_back_kept: true,
    ...overrides,
  };
}

/** The time `minutes` before now, as the updater writes one. */
function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * MINUTE_MILLISECONDS).toISOString();
}

interface UpdatingMachine {
  readonly layout: MachineLayout;
  readonly logger: RecordingLogger;
  readonly systemctl: StandInSystemctl;
  readonly statePath: string;
  readonly unfinishedPath: string;
  readonly logPath: string;
  readonly checkRequestPath: string;
  readonly runRequestPath: string;
  operate(operationPath: string, body?: unknown): Promise<OperationAnswer>;
  read(): Promise<MachineUpdate>;
  writeState(state: UpdaterStateFile): void;
  /** Leave the updater's mark of a run that has started and recorded no outcome, as written `minutes` ago. */
  markUnfinished(minutes?: number): void;
}

interface UpdatingMachineOptions {
  /** What the stand-in for systemctl does once it has noted what it was run with. */
  readonly script?: (layout: MachineLayout) => string;
  readonly checkWaitMilliseconds?: number;
  /** Whether a stand-in for systemctl is where the doorway looks for it. */
  readonly isSystemctlInstalled?: boolean;
}

/** A machine whose doorway runs, over an updater's directories of the test's own. */
async function startUpdatingMachine(options: UpdatingMachineOptions = {}): Promise<UpdatingMachine> {
  const made = makeMachineLayout();
  const layout: MachineLayout = {
    ...made,
    configuration: {
      ...made.configuration,
      updateCheckWaitMilliseconds: options.checkWaitMilliseconds ?? made.configuration.updateCheckWaitMilliseconds,
    },
  };
  const { updateStateDirectory, updateRequestDirectory, systemctlPath, ownerSocketPath } = layout.configuration;
  // The package creates the updater's directory when it is installed.
  mkdirSync(updateStateDirectory, { recursive: true, mode: 0o700 });
  const systemctl: StandInSystemctl =
    (options.isSystemctlInstalled ?? true)
      ? writeStandInSystemctl(systemctlPath, options.script?.(layout) ?? '')
      : { readCalls: () => [] };
  const logger = createRecordingLogger();
  await startMachine(layout, logger);
  const statePath = join(updateStateDirectory, 'state.json');
  const unfinishedPath = join(updateStateDirectory, 'unfinished');
  const operate = (operationPath: string, body?: unknown): Promise<OperationAnswer> =>
    sendOperation(ownerSocketPath, operationPath, body);
  return {
    layout,
    logger,
    systemctl,
    statePath,
    unfinishedPath,
    logPath: join(updateStateDirectory, 'last.log'),
    checkRequestPath: join(updateRequestDirectory, 'check.env'),
    runRequestPath: join(updateRequestDirectory, 'request.env'),
    operate,
    read: async () => {
      const answer = await operate('update');
      expect(answer.status).toBe(200);
      return answer.body as MachineUpdate;
    },
    writeState: (state) => {
      writeFileSync(statePath, JSON.stringify(state));
    },
    markUnfinished: (minutes = 0) => {
      writeFileSync(unfinishedPath, 'DOORWAY_UPDATE_CHANNEL=stable\nDOORWAY_UPDATE_VERSION=0.3.0\n');
      // By the clock the doorway reads, which a test may have set.
      const writtenAt = new Date(Date.now() - minutes * MINUTE_MILLISECONDS);
      utimesSync(unfinishedPath, writtenAt, writtenAt);
    },
  };
}

function updateOf(answer: OperationAnswer): MachineUpdate {
  expect(answer.status).toBe(200);
  return (answer.body as UpdateAnswer).update;
}

function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('the configuration of a machine’s doorway', () => {
  it('names where the updater’s files are, where the health line goes, and the systemctl its units are started with', () => {
    expect(readMachineConfiguration(MACHINE_ENVIRONMENT)).toMatchObject({
      updateStateDirectory: '/var/lib/imbue-doorway/update',
      updateRequestDirectory: '/run/imbue-doorway-update',
      healthFilePath: '/run/imbue-doorway/health',
      systemctlPath: '/usr/bin/systemctl',
      updateCheckWaitMilliseconds: 30_000,
    });
  });

  it.each([
    ['DOORWAY_UPDATE_STATE_DIRECTORY', undefined, 'DOORWAY_UPDATE_STATE_DIRECTORY'],
    ['DOORWAY_UPDATE_STATE_DIRECTORY', 'update', 'absolute path'],
    ['DOORWAY_UPDATE_REQUEST_DIRECTORY', undefined, 'DOORWAY_UPDATE_REQUEST_DIRECTORY'],
    ['DOORWAY_UPDATE_REQUEST_DIRECTORY', 'requests', 'absolute path'],
    ['DOORWAY_HEALTH_FILE', undefined, 'DOORWAY_HEALTH_FILE'],
    ['DOORWAY_HEALTH_FILE', 'health', 'absolute path'],
    ['DOORWAY_SYSTEMCTL_PATH', undefined, 'DOORWAY_SYSTEMCTL_PATH'],
    ['DOORWAY_SYSTEMCTL_PATH', 'systemctl', 'absolute path'],
  ])('is refused when %s is %j', (name, value, message) => {
    expect(() => readMachineConfiguration({ ...MACHINE_ENVIRONMENT, [name]: value })).toThrow(message);
  });
});

describe('the status of a machine’s doorway', () => {
  it('names the three operations of its update, and the version of the package it was started from', async () => {
    const machine = await startUpdatingMachine();

    const status = (await machine.operate('status')).body as DoorwayStatus;

    expect(status.operations).toEqual(expect.arrayContaining(['update', 'update.check', 'update.start']));
    expect(status.package_version).toBe(machine.layout.configuration.packageVersion);
    expect(status.package_version).toBe((await machine.read()).installed_version);
  });
});

describe('the doorway of a computer, which the app ships', () => {
  beforeEach(() => {
    setDesktopExtensionEnvironmentForTest();
  });

  it('names no operation of an update and no package, and serves nothing at their paths', async () => {
    const layout = await makeDesktopLayout();
    const doorway = await startDesktop(layout.configuration);
    const operate = (operationPath: string, body?: unknown): Promise<OperationAnswer> =>
      sendOperation(doorway.ownerSocketPath(), operationPath, body);

    const status = (await operate('status')).body as DoorwayStatus;
    const read = await operate('update');
    const check = await operate('update/check', { channel: 'stable' });
    const start = await operate('update/start', { channel: 'stable', version: '0.3.0' });

    expect(status.operations.filter((name) => name.startsWith('update'))).toEqual([]);
    expect(status.package_version).toBeNull();
    expect([read.status, check.status, start.status]).toEqual([404, 404, 404]);
    expect(read.body).toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('the read of a machine’s update', () => {
  it('answers a machine that was never checked with the version it runs and nothing else, and reaches for no unit', async () => {
    const machine = await startUpdatingMachine();

    const update = await machine.read();

    expect(update).toEqual({
      installed_version: '0.0.0+vectors',
      channel: null,
      candidate_version: null,
      is_update_available: false,
      checked_at: null,
      check_failure: null,
      activity: 'IDLE',
      last_run: null,
    });
    expect(machine.systemctl.readCalls()).toEqual([]);
    expect(existsSync(dirname(machine.checkRequestPath))).toBe(false);
  });

  it('answers what the last check and the last run came to, with the end of what the run printed', async () => {
    const machine = await startUpdatingMachine();
    const lastRun = runFile({
      started_at: '2026-11-30T09:00:00Z',
      finished_at: '2026-11-30T09:01:10Z',
      outcome: 'ROLLED_BACK',
      reason: 'NOT_SERVING_AFTER_INSTALL',
    });
    machine.writeState(stateFile({ last_run: lastRun }));
    writeFileSync(machine.logPath, 'Setting up imbue-doorway (0.3.0) ...\nThe previous package is put back.\n');

    const update = await machine.read();

    expect(update).toEqual({
      installed_version: '0.0.0+vectors',
      channel: 'stable',
      candidate_version: '0.3.0',
      is_update_available: true,
      checked_at: '2026-12-01T10:15:00Z',
      check_failure: null,
      activity: 'IDLE',
      last_run: {
        ...lastRun,
        log_tail: 'Setting up imbue-doorway (0.3.0) ...\nThe previous package is put back.\n',
      },
    });
  });

  it('answers the version of its own package as installed, and no update when the candidate is that version', async () => {
    const machine = await startUpdatingMachine();
    machine.writeState(
      stateFile({ installed_version: '0.0.0+older', candidate_version: '0.0.0+vectors', is_update_available: true })
    );

    const update = await machine.read();

    expect(update.installed_version).toBe('0.0.0+vectors');
    expect(update.candidate_version).toBe('0.0.0+vectors');
    expect(update.is_update_available).toBe(false);
  });

  it('answers the end of a long log alone: at most 8 KB of it, cut at a character', async () => {
    const machine = await startUpdatingMachine();
    machine.writeState(stateFile({ last_run: runFile({ finished_at: minutesAgo(1), outcome: 'UPDATED' }) }));
    // Each character is three bytes, and the line before them puts the cut inside one.
    const log = `x\n${'€'.repeat(4000)}\nthe last line\n`;
    writeFileSync(machine.logPath, log);

    const logTail = (await machine.read()).last_run?.log_tail ?? '';

    expect(log.endsWith(logTail)).toBe(true);
    expect(logTail.endsWith('\nthe last line\n')).toBe(true);
    expect(logTail.startsWith('€')).toBe(true);
    expect(Buffer.byteLength(logTail, 'utf-8')).toBeLessThanOrEqual(8 * 1024);
    expect(Buffer.byteLength(logTail, 'utf-8')).toBeGreaterThan(8 * 1024 - 3);
  });

  it('answers a run with no log as one that printed nothing', async () => {
    const machine = await startUpdatingMachine();
    machine.writeState(stateFile({ last_run: runFile({ finished_at: minutesAgo(1), outcome: 'FAILED' }) }));

    expect((await machine.read()).last_run?.log_tail).toBe('');
  });

  it.each(['DOWNLOADING', 'INSTALLING', 'VERIFYING', 'ROLLING_BACK'])(
    'answers %s as what the machine is doing while the mark of an unfinished run is there, and as idle once it is gone',
    async (activity) => {
      const machine = await startUpdatingMachine();
      machine.writeState(stateFile({ activity, last_run: runFile({ started_at: minutesAgo(1) }) }));
      machine.markUnfinished();

      const underWay = await machine.read();
      rmSync(machine.unfinishedPath);
      const afterwards = await machine.read();

      expect(underWay.activity).toBe(activity);
      expect(afterwards.activity).toBe('IDLE');
      expect(afterwards.last_run).toEqual(underWay.last_run);
    }
  );

  it('answers a run that is unfinished more than ten minutes after it started as stalled, and one short of that as under way', async () => {
    const machine = await startUpdatingMachine();

    machine.markUnfinished(9);
    machine.writeState(stateFile({ activity: 'INSTALLING', last_run: runFile({ started_at: minutesAgo(9) }) }));
    const short = await machine.read();
    machine.markUnfinished(11);
    machine.writeState(stateFile({ activity: 'INSTALLING', last_run: runFile({ started_at: minutesAgo(11) }) }));
    const long = await machine.read();

    expect(short.activity).toBe('INSTALLING');
    expect(long.activity).toBe('STALLED');
    expect(long.last_run?.outcome).toBeNull();
  });

  it('answers a run the updater took up again less than ten minutes ago as under way, however long ago it started', async () => {
    const machine = await startUpdatingMachine();
    machine.writeState(stateFile({ activity: 'INSTALLING', last_run: runFile({ started_at: minutesAgo(90) }) }));

    // The updater writes its mark again when it takes a run up, as after a boot, and keeps when the run started.
    machine.markUnfinished(9);
    const takenUp = await machine.read();
    machine.markUnfinished(11);
    const leftAlone = await machine.read();

    expect(takenUp.activity).toBe('INSTALLING');
    expect(leftAlone.activity).toBe('STALLED');
  });

  it('answers an unfinished run the state names no start of as stalled once its mark is ten minutes old', async () => {
    const machine = await startUpdatingMachine();

    machine.markUnfinished(9);
    const unnamedAndNew = await machine.read();
    machine.markUnfinished(11);
    const unnamedAndOld = await machine.read();
    machine.writeState(stateFile({ activity: 'INSTALLING', last_run: runFile({ started_at: 'some time ago' }) }));
    const unreadableAndOld = await machine.read();
    machine.markUnfinished(9);
    const unreadableAndNew = await machine.read();

    expect(unnamedAndNew.activity).toBe('IDLE');
    expect(unnamedAndOld.activity).toBe('STALLED');
    expect(unreadableAndOld.activity).toBe('STALLED');
    expect(unreadableAndNew.activity).toBe('INSTALLING');
  });

  it('answers a run whose outcome the state records as ended, whatever mark an updater did not live to remove', async () => {
    const machine = await startUpdatingMachine();
    const endedRun = runFile({ started_at: minutesAgo(30), finished_at: minutesAgo(29), outcome: 'ROLLED_BACK' });
    machine.writeState(stateFile({ last_run: endedRun }));
    machine.markUnfinished(29);

    const read = await machine.read();
    const answer = await machine.operate('update/start', { channel: 'stable', version: '0.4.0' });

    expect(read).toMatchObject({ activity: 'IDLE', last_run: { outcome: 'ROLLED_BACK' } });
    // No run is under way, so one for another version is started.
    expect(updateOf(answer)).toMatchObject({ activity: 'DOWNLOADING', last_run: { target_version: '0.4.0' } });
    expect(machine.systemctl.readCalls()).toEqual([RUN_CALL]);
  });

  it('believes a state that says a check is running for two minutes after it was written, and no longer', async () => {
    const machine = await startUpdatingMachine();
    machine.writeState(stateFile({ activity: 'CHECKING' }));

    const fresh = await machine.read();
    const longAgo = new Date(Date.now() - 3 * MINUTE_MILLISECONDS);
    utimesSync(machine.statePath, longAgo, longAgo);
    const stale = await machine.read();

    expect(fresh.activity).toBe('CHECKING');
    expect(stale.activity).toBe('IDLE');
  });

  it.each([
    ['is not JSON', '{"channel": "stable", '],
    ['is JSON and no object', '["stable"]'],
    ['lacks a member', JSON.stringify({ ...stateFile(), activity: undefined })],
    ['holds a member of another kind', JSON.stringify({ ...stateFile(), is_update_available: 'yes' })],
    ['holds a run that lacks a member', JSON.stringify(stateFile({ last_run: { ...runFile(), started_at: undefined } as never }))],
  ])('answers a state file that %s as a machine that was never checked, and says so in its log once', async (_name, text) => {
    const machine = await startUpdatingMachine();
    writeFileSync(machine.statePath, text);

    const first = await machine.read();
    const second = await machine.read();

    expect(first).toMatchObject({ channel: null, candidate_version: null, activity: 'IDLE', last_run: null });
    expect(second).toEqual(first);
    const warnings = machine.logger.lines.filter((line) => line.includes(machine.statePath));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^WARNING /);
    // What the file holds is the updater's, and none of it is written into the log.
    expect(warnings[0]).not.toContain('stable');
  });

  it('answers a word the updater wrote that it does not know as it is, and leaves out a member it does not know', async () => {
    const machine = await startUpdatingMachine();
    writeFileSync(
      machine.statePath,
      JSON.stringify({
        ...stateFile({
          channel: 'nightly',
          check_failure: 'PROXY_REFUSED',
          activity: 'REBOOTING',
          last_run: runFile({ outcome: 'PARTLY_UPDATED', reason: 'DISK_FULL', finished_at: minutesAgo(1) }),
        }),
        added_by_a_later_updater: true,
      })
    );

    const update = await machine.read();

    expect(update).toMatchObject({
      channel: 'nightly',
      check_failure: 'PROXY_REFUSED',
      activity: 'REBOOTING',
      last_run: { outcome: 'PARTLY_UPDATED', reason: 'DISK_FULL' },
    });
    expect(Object.keys(update)).not.toContain('added_by_a_later_updater');
  });

  it('is read with GET alone', async () => {
    const machine = await startUpdatingMachine();

    const posted = await machine.operate('update', {});

    expect(posted).toMatchObject({ status: 400, body: { code: 'BAD_REQUEST' } });
  });
});

describe('a check of a machine’s channel', () => {
  /** A stand-in whose check writes the state the test prepared, as the unit's updater would have. */
  function checkThatWrites(state: UpdaterStateFile): (layout: MachineLayout) => string {
    return (layout) => {
      const preparedPath = join(layout.root, 'state-the-check-writes.json');
      writeFileSync(preparedPath, JSON.stringify(state));
      return `cp '${preparedPath}' '${join(layout.configuration.updateStateDirectory, 'state.json')}'`;
    };
  }

  it('writes the channel where the unit reads it, starts the unit and waits for it, and answers what the check wrote', async () => {
    const checked = stateFile({ channel: 'beta', candidate_version: '0.4.0', checked_at: '2026-12-02T08:00:00Z' });
    const machine = await startUpdatingMachine({ script: checkThatWrites(checked) });

    const answer = await machine.operate('update/check', { channel: 'beta' });

    expect(updateOf(answer)).toEqual({
      installed_version: '0.0.0+vectors',
      channel: 'beta',
      candidate_version: '0.4.0',
      is_update_available: true,
      checked_at: '2026-12-02T08:00:00Z',
      check_failure: null,
      activity: 'IDLE',
      last_run: null,
    });
    expect(readFileSync(machine.checkRequestPath, 'utf-8')).toBe('DOORWAY_UPDATE_CHANNEL=beta\n');
    expect(modeOf(machine.checkRequestPath)).toBe(0o600);
    expect(modeOf(dirname(machine.checkRequestPath))).toBe(0o700);
    expect(machine.systemctl.readCalls()).toEqual([CHECK_CALL]);
    expect(existsSync(machine.runRequestPath)).toBe(false);
  });

  it.each(['stable', 'beta', 'alpha'])('takes the channel %s', async (channel) => {
    const machine = await startUpdatingMachine();

    const answer = await machine.operate('update/check', { channel });

    expect(answer.status).toBe(200);
    expect(readFileSync(machine.checkRequestPath, 'utf-8')).toBe(`DOORWAY_UPDATE_CHANNEL=${channel}\n`);
  });

  it('runs a check each time it is delivered, and answers the same of a machine nothing changed on', async () => {
    const machine = await startUpdatingMachine();
    machine.writeState(stateFile());

    const first = await machine.operate('update/check', { channel: 'stable' });
    const second = await machine.operate('update/check', { channel: 'stable' });

    expect(second).toEqual(first);
    expect(machine.systemctl.readCalls()).toEqual([CHECK_CALL, CHECK_CALL]);
  });

  it('answers what a check that failed wrote, and says in its log how the unit ended', async () => {
    const failed = stateFile({ check_failure: 'REPOSITORY_NOT_REACHED' });
    const machine = await startUpdatingMachine({
      script: (layout) => `${checkThatWrites(failed)(layout)}\necho 'the check failed' >&2\nexit 1`,
    });

    const answer = await machine.operate('update/check', { channel: 'stable' });

    expect(updateOf(answer)).toMatchObject({ check_failure: 'REPOSITORY_NOT_REACHED', candidate_version: '0.3.0' });
    expect(machine.logger.lines).toContainEqual(expect.stringMatching(/^WARNING .*ended with 1: the check failed$/));
  });

  it('answers the state it has as checking when the check outlasts the wait, and the state as it is to the next read', async () => {
    const gatePath = join(makeTemporaryDirectory(), 'the-check-may-end');
    const machine = await startUpdatingMachine({ script: () => shellWaitFor(gatePath), checkWaitMilliseconds: 200 });
    machine.writeState(stateFile());

    const answer = await machine.operate('update/check', { channel: 'stable' });
    writeFileSync(gatePath, '');

    expect(updateOf(answer)).toMatchObject({ activity: 'CHECKING', candidate_version: '0.3.0' });
    expect(machine.systemctl.readCalls()).toEqual([CHECK_CALL]);
    expect((await machine.read()).activity).toBe('IDLE');
  });

  it('answers a run that is under way as what the machine is doing, though the check outlasted the wait', async () => {
    const gatePath = join(makeTemporaryDirectory(), 'the-check-may-end');
    const machine = await startUpdatingMachine({ script: () => shellWaitFor(gatePath), checkWaitMilliseconds: 200 });
    machine.writeState(stateFile({ activity: 'INSTALLING', last_run: runFile() }));
    machine.markUnfinished();

    const answer = await machine.operate('update/check', { channel: 'stable' });
    writeFileSync(gatePath, '');

    expect(updateOf(answer).activity).toBe('INSTALLING');
  });

  it.each([
    ['a channel that is none of the three', { channel: 'nightly' }],
    ['a channel with something after it', { channel: 'stable\nDOORWAY_UPDATE_VERSION=0.1.0' }],
    ['a channel in other letters', { channel: 'Stable' }],
    ['an empty channel', { channel: '' }],
    ['a channel that is no text', { channel: 3 }],
    ['no channel', {}],
    ['a member it does not take', { channel: 'stable', version: '0.3.0' }],
  ])('is refused for %s, and nothing is written or started', async (_name, body) => {
    const machine = await startUpdatingMachine();

    const answer = await machine.operate('update/check', body);

    expect(answer).toMatchObject({ status: 400, body: { code: 'BAD_REQUEST' } });
    expect(existsSync(dirname(machine.checkRequestPath))).toBe(false);
    expect(machine.systemctl.readCalls()).toEqual([]);
  });

  it('fails as the doorway’s own failure on a machine with no systemctl where the doorway looks for it', async () => {
    const machine = await startUpdatingMachine({ isSystemctlInstalled: false });

    const answer = await machine.operate('update/check', { channel: 'stable' });

    expect(answer).toMatchObject({ status: 500, body: { code: 'INTERNAL_ERROR' } });
    expect(machine.logger.lines).toContainEqual(expect.stringContaining('could not be run'));
  });
});

describe('the start of a machine’s update', () => {
  const START = { channel: 'stable', version: '0.3.0' };

  it('writes the channel and the version where the unit reads them, starts the unit without waiting, and answers the run as under way', async () => {
    const machine = await startUpdatingMachine();
    machine.writeState(stateFile());
    const before = Date.now();

    const update = updateOf(await machine.operate('update/start', START));

    expect(readFileSync(machine.runRequestPath, 'utf-8')).toBe(
      'DOORWAY_UPDATE_CHANNEL=stable\nDOORWAY_UPDATE_VERSION=0.3.0\n'
    );
    expect(modeOf(machine.runRequestPath)).toBe(0o600);
    expect(modeOf(dirname(machine.runRequestPath))).toBe(0o700);
    expect(machine.systemctl.readCalls()).toEqual([RUN_CALL]);
    expect(existsSync(machine.checkRequestPath)).toBe(false);
    expect(update).toMatchObject({
      installed_version: '0.0.0+vectors',
      candidate_version: '0.3.0',
      activity: 'DOWNLOADING',
      last_run: {
        target_version: '0.3.0',
        from_version: '0.0.0+vectors',
        channel: 'stable',
        finished_at: null,
        outcome: null,
        reason: null,
        is_way_back_kept: false,
        log_tail: '',
      },
    });
    expect(update.last_run?.started_at).toMatch(/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/);
    expect(Date.parse(update.last_run?.started_at ?? '')).toBeGreaterThan(before - 1000);
  });

  it('does not wait for the unit, which it starts with the option that has systemctl return at once', async () => {
    // The stand-in ends only when the test lets it, as a systemctl that waited for the run would.
    const gatePath = join(makeTemporaryDirectory(), 'the-run-may-end');
    const machine = await startUpdatingMachine({
      script: () => `case "$*" in *--no-block*) exit 0;; esac\n${shellWaitFor(gatePath)}`,
    });

    const answer = await machine.operate('update/start', START);
    writeFileSync(gatePath, '');

    expect(answer.status).toBe(200);
    expect(machine.systemctl.readCalls()).toEqual([RUN_CALL]);
  });

  it('answers the same and starts nothing when it is delivered a second time, and the read answers the run too', async () => {
    const machine = await startUpdatingMachine();
    machine.writeState(stateFile());

    const first = await machine.operate('update/start', START);
    const second = await machine.operate('update/start', START);
    const read = await machine.read();

    expect(second).toEqual(first);
    expect(read).toEqual(updateOf(first));
    expect(machine.systemctl.readCalls()).toEqual([RUN_CALL]);
  });

  it('answers what the updater says of the run once its state names it', async () => {
    const machine = await startUpdatingMachine();
    const lastRunBefore = runFile({
      target_version: '0.2.0',
      started_at: '2026-11-20T09:00:00Z',
      finished_at: '2026-11-20T09:01:00Z',
      outcome: 'UPDATED',
    });
    machine.writeState(stateFile({ last_run: lastRunBefore }));

    const started = updateOf(await machine.operate('update/start', START));
    // The updater marks the run before it writes its state, and the run it names until then is the last one.
    machine.markUnfinished();
    const marked = await machine.read();
    const failedRun = runFile({ finished_at: new Date().toISOString(), outcome: 'FAILED', reason: 'VERSION_NOT_FOUND' });
    machine.writeState(stateFile({ last_run: failedRun }));
    rmSync(machine.unfinishedPath);
    const ended = await machine.read();

    expect(started.last_run?.target_version).toBe('0.3.0');
    expect(marked).toEqual(started);
    expect(ended.activity).toBe('IDLE');
    expect(ended.last_run).toEqual({ ...failedRun, log_tail: '' });
  });

  it('shows a run whose unit it started for two minutes, and then answers the updater’s state, which never named it', async () => {
    const startedAt = new Date('2026-12-01T10:20:00Z');
    vi.useFakeTimers({ toFake: ['Date'], now: startedAt });
    const machine = await startUpdatingMachine();
    machine.writeState(stateFile());

    await machine.operate('update/start', START);
    vi.setSystemTime(startedAt.getTime() + 2 * MINUTE_MILLISECONDS);
    const shown = await machine.read();
    vi.setSystemTime(startedAt.getTime() + 2 * MINUTE_MILLISECONDS + 1000);
    const forgotten = await machine.read();

    expect(shown).toMatchObject({ activity: 'DOWNLOADING', last_run: { started_at: '2026-12-01T10:20:00Z' } });
    expect(forgotten).toMatchObject({ activity: 'IDLE', last_run: null });
  });

  it('refuses a start for another version while the run it started is not yet in the updater’s state', async () => {
    const machine = await startUpdatingMachine();

    await machine.operate('update/start', START);
    const another = await machine.operate('update/start', { channel: 'stable', version: '0.4.0' });

    expect(another).toMatchObject({ status: 409, body: { code: 'UPDATE_IN_PROGRESS', detail: null } });
    expect(readFileSync(machine.runRequestPath, 'utf-8')).toContain('DOORWAY_UPDATE_VERSION=0.3.0\n');
    expect(machine.systemctl.readCalls()).toEqual([RUN_CALL]);
  });

  it('starts one run when two starts for two versions arrive together, and refuses the other', async () => {
    const machine = await startUpdatingMachine();

    const answers = await Promise.all([
      machine.operate('update/start', START),
      machine.operate('update/start', { channel: 'stable', version: '0.4.0' }),
    ]);

    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
    expect(machine.systemctl.readCalls()).toEqual([RUN_CALL]);
  });

  it('answers the state and starts nothing for the version a run is under way for', async () => {
    const machine = await startUpdatingMachine();
    machine.writeState(stateFile({ activity: 'VERIFYING', last_run: runFile({ started_at: minutesAgo(2) }) }));
    machine.markUnfinished();

    const answer = await machine.operate('update/start', START);

    expect(updateOf(answer)).toEqual(await machine.read());
    expect(updateOf(answer).activity).toBe('VERIFYING');
    expect(existsSync(dirname(machine.runRequestPath))).toBe(false);
    expect(machine.systemctl.readCalls()).toEqual([]);
  });

  it('refuses a start for another version than the one a run is under way for, and writes and starts nothing', async () => {
    const machine = await startUpdatingMachine();
    machine.writeState(stateFile({ activity: 'DOWNLOADING', last_run: runFile({ started_at: minutesAgo(1) }) }));
    machine.markUnfinished();

    const answer = await machine.operate('update/start', { channel: 'stable', version: '0.4.0' });

    expect(answer).toEqual({
      status: 409,
      body: { code: 'UPDATE_IN_PROGRESS', error: expect.stringContaining('0.3.0') as string, detail: null },
    });
    expect(existsSync(dirname(machine.runRequestPath))).toBe(false);
    expect(machine.systemctl.readCalls()).toEqual([]);
  });

  it('refuses a start while a run is unfinished that nothing names the version of, until that run has stalled', async () => {
    const machine = await startUpdatingMachine();
    machine.markUnfinished();

    const refused = await machine.operate('update/start', START);
    const callsWhenRefused = machine.systemctl.readCalls();
    machine.markUnfinished(11);
    const taken = await machine.operate('update/start', START);

    expect(refused).toMatchObject({ status: 409, body: { code: 'UPDATE_IN_PROGRESS' } });
    expect(callsWhenRefused).toEqual([]);
    // Nothing says which version to wait for, so the start takes the stalled run's place.
    expect(updateOf(taken)).toMatchObject({ activity: 'DOWNLOADING', last_run: { target_version: '0.3.0' } });
    expect(machine.systemctl.readCalls()).toEqual([RUN_CALL]);
  });

  it('answers the state and starts nothing for the version the machine runs', async () => {
    const machine = await startUpdatingMachine();
    machine.writeState(stateFile());

    const answer = await machine.operate('update/start', { channel: 'stable', version: '0.0.0+vectors' });

    expect(updateOf(answer)).toEqual(await machine.read());
    expect(updateOf(answer)).toMatchObject({ activity: 'IDLE', last_run: null });
    expect(existsSync(dirname(machine.runRequestPath))).toBe(false);
    expect(machine.systemctl.readCalls()).toEqual([]);
  });

  it('starts the unit again for the version a stalled run was for, and no longer answers the run as stalled', async () => {
    const machine = await startUpdatingMachine();
    const stalledRun = runFile({ started_at: minutesAgo(30) });
    machine.writeState(stateFile({ activity: 'INSTALLING', last_run: stalledRun }));
    machine.markUnfinished(30);
    const before = await machine.read();

    const answer = await machine.operate('update/start', START);
    const again = await machine.operate('update/start', START);

    expect(before.activity).toBe('STALLED');
    expect(updateOf(answer)).toMatchObject({ activity: 'INSTALLING', last_run: { ...stalledRun, log_tail: '' } });
    expect(again).toEqual(answer);
    expect(readFileSync(machine.runRequestPath, 'utf-8')).toBe(
      'DOORWAY_UPDATE_CHANNEL=stable\nDOORWAY_UPDATE_VERSION=0.3.0\n'
    );
    expect(machine.systemctl.readCalls()).toEqual([RUN_CALL]);
  });

  it('takes a stalled run up with the channel it was started with, whichever one the start names', async () => {
    const machine = await startUpdatingMachine();
    const stalledRun = runFile({ channel: 'stable', started_at: minutesAgo(30) });
    machine.writeState(stateFile({ activity: 'ROLLING_BACK', last_run: stalledRun }));
    machine.markUnfinished(30);

    const answer = await machine.operate('update/start', { channel: 'beta', version: '0.3.0' });

    // The updater carries on only the request the run was started with: any other is a new run to it.
    expect(readFileSync(machine.runRequestPath, 'utf-8')).toBe(
      'DOORWAY_UPDATE_CHANNEL=stable\nDOORWAY_UPDATE_VERSION=0.3.0\n'
    );
    expect(updateOf(answer)).toMatchObject({ activity: 'ROLLING_BACK', last_run: { ...stalledRun, log_tail: '' } });
    expect(machine.systemctl.readCalls()).toEqual([RUN_CALL]);
  });

  it('takes a stalled run up with the channel the start names when the run names none it knows', async () => {
    const machine = await startUpdatingMachine();
    machine.writeState(
      stateFile({ activity: 'INSTALLING', last_run: runFile({ channel: 'nightly', started_at: minutesAgo(30) }) })
    );
    machine.markUnfinished(30);

    await machine.operate('update/start', { channel: 'beta', version: '0.3.0' });

    expect(readFileSync(machine.runRequestPath, 'utf-8')).toBe(
      'DOORWAY_UPDATE_CHANNEL=beta\nDOORWAY_UPDATE_VERSION=0.3.0\n'
    );
  });

  it('starts the unit again for a stalled run to the version the machine already runs, which the updater has still to end', async () => {
    const machine = await startUpdatingMachine();
    machine.writeState(
      stateFile({
        activity: 'VERIFYING',
        last_run: runFile({ target_version: '0.0.0+vectors', from_version: '0.0.0+older', started_at: minutesAgo(30) }),
      })
    );
    machine.markUnfinished(30);

    const answer = await machine.operate('update/start', { channel: 'stable', version: '0.0.0+vectors' });

    expect(updateOf(answer).activity).toBe('VERIFYING');
    expect(machine.systemctl.readCalls()).toEqual([RUN_CALL]);
  });

  it('answers a run it took up again as stalled once more when it is still unfinished ten minutes later', async () => {
    const takenUpAt = new Date('2026-12-01T11:00:00Z');
    vi.useFakeTimers({ toFake: ['Date'], now: takenUpAt });
    const machine = await startUpdatingMachine();
    machine.writeState(
      stateFile({ activity: 'INSTALLING', last_run: runFile({ started_at: '2026-12-01T10:20:00Z' }) })
    );
    machine.markUnfinished(40);

    await machine.operate('update/start', START);
    vi.setSystemTime(takenUpAt.getTime() + 10 * MINUTE_MILLISECONDS);
    const underWay = await machine.read();
    vi.setSystemTime(takenUpAt.getTime() + 10 * MINUTE_MILLISECONDS + 1000);
    const stalled = await machine.read();

    expect(underWay.activity).toBe('INSTALLING');
    expect(stalled.activity).toBe('STALLED');
  });

  it('refuses a start for another version than the one a stalled run was for', async () => {
    const machine = await startUpdatingMachine();
    machine.writeState(stateFile({ activity: 'INSTALLING', last_run: runFile({ started_at: minutesAgo(30) }) }));
    machine.markUnfinished(30);

    const answer = await machine.operate('update/start', { channel: 'stable', version: '0.4.0' });

    expect(answer).toMatchObject({ status: 409, body: { code: 'UPDATE_IN_PROGRESS' } });
    expect(machine.systemctl.readCalls()).toEqual([]);
  });

  it.each([
    ['0.3.0', 'a release'],
    ['0.3.0~dev.20261201T101500.4f2a9c1b77de', 'a development build'],
    ['1:2.0-1+b2', 'no version: it holds a colon'],
    ['v0.3.0', 'no version: it begins with a letter'],
    ['', 'no version: it is empty'],
    ['0.3.0 ', 'no version: it ends with a space'],
    ['0.3.0\n', 'no version: it ends with a line break'],
    ['0.3.0\nDOORWAY_UPDATE_CHANNEL=alpha', 'no version: it holds a second line'],
    ['0.3.0;reboot', 'no version: it holds a semicolon'],
    ['0.3.0$(reboot)', 'no version: it holds a dollar sign'],
    ['0/../../etc', 'no version: it holds a slash'],
    [`0${'.1'.repeat(31)}a`, 'a version of 64 characters'],
    [`0${'.1'.repeat(32)}`, 'no version: it is 65 characters long'],
  ])('takes %j as %s', async (version, kind) => {
    const machine = await startUpdatingMachine();

    const answer = await machine.operate('update/start', { channel: 'stable', version });

    if (kind.startsWith('no version')) {
      expect(answer).toMatchObject({ status: 400, body: { code: 'BAD_REQUEST' } });
      expect(existsSync(dirname(machine.runRequestPath))).toBe(false);
      expect(machine.systemctl.readCalls()).toEqual([]);
    } else {
      expect(answer.status).toBe(200);
      expect(readFileSync(machine.runRequestPath, 'utf-8')).toBe(
        `DOORWAY_UPDATE_CHANNEL=stable\nDOORWAY_UPDATE_VERSION=${version}\n`
      );
      expect(machine.systemctl.readCalls()).toEqual([RUN_CALL]);
    }
  });

  it.each([
    ['a channel that is none of the three', { channel: 'nightly', version: '0.3.0' }],
    ['no channel', { version: '0.3.0' }],
    ['no version', { channel: 'stable' }],
    ['a version that is no text', { channel: 'stable', version: 3 }],
    ['a member it does not take', { channel: 'stable', version: '0.3.0', unit: 'reboot.target' }],
  ])('is refused for %s, and nothing is written or started', async (_name, body) => {
    const machine = await startUpdatingMachine();

    const answer = await machine.operate('update/start', body);

    expect(answer).toMatchObject({ status: 400, body: { code: 'BAD_REQUEST' } });
    expect(existsSync(dirname(machine.runRequestPath))).toBe(false);
    expect(machine.systemctl.readCalls()).toEqual([]);
  });

  it('fails as the doorway’s own failure when systemd does not take the unit’s start, and shows no run', async () => {
    const machine = await startUpdatingMachine({ script: () => "echo 'Unit not found.' >&2\nexit 5" });
    machine.writeState(stateFile());

    const answer = await machine.operate('update/start', START);

    expect(answer).toMatchObject({ status: 500, body: { code: 'INTERNAL_ERROR' } });
    expect(machine.logger.lines).toContainEqual(expect.stringContaining('could not be started (5): Unit not found.'));
    expect(await machine.read()).toMatchObject({ activity: 'IDLE', last_run: null });
  });
});

describe('the units of the updater, as the doorway starts them', () => {
  it('runs systemctl with the arguments of each unit and nothing of its own environment', async () => {
    const root = makeTemporaryDirectory();
    const systemctlPath = join(root, 'systemctl');
    const environmentPath = join(root, 'environment');
    const systemctl = writeStandInSystemctl(systemctlPath, `env > '${environmentPath}'`);
    const units = createSystemctlUpdaterUnits(systemctlPath, 5000, createRecordingLogger());

    const checked = await units.runCheck();
    await units.startRun();

    expect(checked).toBe('ENDED');
    expect(systemctl.readCalls()).toEqual([CHECK_CALL, RUN_CALL]);
    const handed = readFileSync(environmentPath, 'utf-8')
      .split('\n')
      .filter((line) => line !== '' && !/^(PWD|SHLVL|OLDPWD|_)=/.test(line));
    expect(handed).toEqual(['PATH=/usr/sbin:/usr/bin:/sbin:/bin']);
  });

  it('answers a check that outlasts its wait as still running, and ends the wait alone', async () => {
    const root = makeTemporaryDirectory();
    const gatePath = join(root, 'the-check-may-end');
    const systemctl = writeStandInSystemctl(join(root, 'systemctl'), shellWaitFor(gatePath));
    const units = createSystemctlUpdaterUnits(join(root, 'systemctl'), 200, createRecordingLogger());

    const checked = await units.runCheck();
    writeFileSync(gatePath, '');

    expect(checked).toBe('STILL_RUNNING');
    expect(systemctl.readCalls()).toEqual([CHECK_CALL]);
  });

  it('fails when there is no systemctl at the path, and when the start of a run is not taken', async () => {
    const root = makeTemporaryDirectory();
    const missing = createSystemctlUpdaterUnits(join(root, 'no-systemctl'), 5000, createRecordingLogger());
    writeStandInSystemctl(join(root, 'systemctl'), 'exit 1');
    const failing = createSystemctlUpdaterUnits(join(root, 'systemctl'), 5000, createRecordingLogger());

    await expect(missing.runCheck()).rejects.toThrow(UpdaterUnitError);
    await expect(missing.startRun()).rejects.toThrow(UpdaterUnitError);
    await expect(failing.startRun()).rejects.toThrow(UpdaterUnitError);
    await expect(failing.runCheck()).resolves.toBe('ENDED');
  });
});

describe('the health line of a machine’s doorway', () => {
  function readHealthLine(layout: MachineLayout): string {
    return readFileSync(layout.configuration.healthFilePath, 'utf-8');
  }

  async function provision(layout: MachineLayout): Promise<void> {
    const answer = await sendDocument(layout, 'apply-state', {
      listen_password: 'machine-password-83617',
      gateway_listen_host: '127.0.0.1',
      restart_gateway: '1',
    });
    expect(answer.outcome).toBe('MNGR_LATCHKEY_OUTCOME=DONE');
  }

  it('is written when the owner side is up, whole and for root alone, on a machine whose agent listener never changes', async () => {
    const layout = makeMachineLayout();
    // A machine that lost its key serves no agent from its first look at its files on, so nothing changes.
    writeMachineFile(layout, 'credentials.json.enc', 'a store whose key was lost');

    await startMachine(layout);

    expect(readHealthLine(layout)).toBe('0.0.0+vectors NOT_SERVING KEY_MISSING\n');
    expect(modeOf(layout.configuration.healthFilePath)).toBe(0o600);
  });

  it('says why no agent is served, then that agents are served once they are, then why they no longer are', async () => {
    const layout = makeMachineLayout();
    await startMachine(layout);
    const beforeProvisioning = readHealthLine(layout);

    await provision(layout);
    const serving = readHealthLine(layout);
    rmSync(join(layout.latchkeyDirectory, 'gateway.conf'));
    await sendDocument(layout, 'apply-state', { restart_gateway: '1' });
    const afterwards = readHealthLine(layout);

    expect(beforeProvisioning).toBe('0.0.0+vectors NOT_SERVING PASSWORD_MISSING\n');
    expect(serving).toBe('0.0.0+vectors SERVING -\n');
    expect(afterwards).toBe('0.0.0+vectors NOT_SERVING LISTEN_ADDRESS_MISSING\n');
  });

  it('names the version of the package the doorway was started from', async () => {
    const made = makeMachineLayout();
    const layout = { ...made, configuration: { ...made.configuration, packageVersion: '0.3.0~dev.20261201T101500.4f2a' } };

    await startMachine(layout);

    expect(readHealthLine(layout)).toBe('0.3.0~dev.20261201T101500.4f2a NOT_SERVING PASSWORD_MISSING\n');
  });

  it('is gone once the doorway has stopped', async () => {
    const layout = makeMachineLayout();
    const doorway = await startMachine(layout);
    await provision(layout);

    await doorway.stop();

    expect(existsSync(layout.configuration.healthFilePath)).toBe(false);
  });

  it('does not keep the doorway from starting where it cannot be written, which the log says', async () => {
    const made = makeMachineLayout();
    const blockingFilePath = join(made.root, 'a-file-and-no-directory');
    writeFileSync(blockingFilePath, '');
    const layout = {
      ...made,
      configuration: { ...made.configuration, healthFilePath: join(blockingFilePath, 'health') },
    };
    const logger = createRecordingLogger();

    await startMachine(layout, logger);

    const status = (await sendOperation(layout.configuration.ownerSocketPath, 'status')).body as DoorwayStatus;
    expect(status.role).toBe('machine');
    expect(logger.lines).toContainEqual(expect.stringMatching(/^ERROR The health line could not be written/));
  });
});
