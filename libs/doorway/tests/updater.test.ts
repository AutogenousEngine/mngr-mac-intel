import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { UPDATE_VERSION_PATTERN } from '../src/operations/types.js';
import { POSIX_SHELL, UPDATER_PATH, isProgramAvailable, readUsualPackage, textOf } from './packageSupport.js';
import { makeTemporaryDirectory, readRecordedCalls, type UpdaterStateFile } from './support.js';

const STAND_INS_DIRECTORY = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'updater_stand_ins');
// The updater takes its locks with flock, and the stand-in for dpkg has the real one order versions.
const CAN_RUN_UPDATER = isProgramAvailable('flock') && isProgramAvailable('dpkg');
const TIME_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;
const POLL_MILLISECONDS = 20;
const WAIT_MILLISECONDS = 15_000;

interface MachineOptions {
  /** The version of the doorway dpkg holds as installed. */
  readonly installed?: string;
  /** The versions the channel's index lists. */
  readonly index?: readonly string[];
  /** The versions whose package the repository holds. */
  readonly pool?: readonly string[];
  /** The health line of the doorway that is running, or null for a doorway that is not. */
  readonly health?: string | null;
  /** The health line the doorway of each version writes once its package is installed. A version left out writes none. */
  readonly healthAfter?: Readonly<Record<string, string>>;
}

interface Machine {
  readonly root: string;
  readonly stateDirectory: string;
  readonly requestDirectory: string;
  readonly healthFile: string;
  readonly sourcesFile: string;
  /** Where apt keeps the packages it downloads. */
  readonly archivesDirectory: string;
  readonly scenarioDirectory: string;
  readonly updaterPath: string;
}

const SOURCES_ENTRY =
  'Types: deb\n' +
  'URIs: https://apt.imbuepackages.com/doorway/release\n' +
  'Suites: stable\n' +
  'Components: main\n' +
  'Signed-By: /usr/share/keyrings/imbue-doorway-archive-keyring.asc\n';

const USUAL_VERSIONS = ['0.1.0', '0.2.0', '0.3.0'] as const;

/**
 * A scratch machine: the updater the package carries, stand-ins for apt and
 * dpkg ahead of the real ones on its PATH, and the files it reads and writes.
 * It runs 0.2.0, serving agents, and follows a channel that is on 0.3.0.
 */
function makeMachine(options: MachineOptions = {}): Machine {
  const root = makeTemporaryDirectory();
  const machine: Machine = {
    root,
    stateDirectory: join(root, 'state'),
    requestDirectory: join(root, 'run-update'),
    healthFile: join(root, 'run-doorway', 'health'),
    sourcesFile: join(root, 'sources', 'imbue-doorway.sources'),
    archivesDirectory: join(root, 'archives'),
    scenarioDirectory: join(root, 'scenario'),
    updaterPath: join(root, 'update'),
  };
  cpSync(STAND_INS_DIRECTORY, join(root, 'bin'), { recursive: true });
  for (const name of readdirSync(join(root, 'bin'))) {
    chmodSync(join(root, 'bin', name), 0o755);
  }
  writeFileSync(machine.updaterPath, textOf(readUsualPackage().dataFiles, UPDATER_PATH));
  mkdirSync(dirname(machine.healthFile), { recursive: true });
  mkdirSync(dirname(machine.sourcesFile), { recursive: true });
  writeFileSync(machine.sourcesFile, SOURCES_ENTRY);
  mkdirSync(join(machine.scenarioDirectory, 'pool'), { recursive: true });
  mkdirSync(join(machine.scenarioDirectory, 'health-after'));
  writeFileSync(join(root, 'installed'), `ii \n${options.installed ?? '0.2.0'}\n`);
  writeFileSync(join(machine.scenarioDirectory, 'index'), (options.index ?? USUAL_VERSIONS).map((v) => `${v}\n`).join(''));
  for (const version of options.pool ?? USUAL_VERSIONS) {
    writeFileSync(join(machine.scenarioDirectory, 'pool', version), '');
  }
  const health = options.health === undefined ? '0.2.0 SERVING -' : options.health;
  if (health !== null) {
    writeFileSync(machine.healthFile, `${health}\n`);
  }
  const healthAfter = options.healthAfter ?? { '0.2.0': '0.2.0 SERVING -', '0.3.0': '0.3.0 SERVING -' };
  for (const [version, line] of Object.entries(healthAfter)) {
    writeFileSync(join(machine.scenarioDirectory, 'health-after', version), `${line}\n`);
  }
  return machine;
}

/** Have a step of the scenario happen: fail saying something, end the updater, or wait. */
function tell(machine: Machine, name: string, content = ''): void {
  writeFileSync(join(machine.scenarioDirectory, name), content);
}

function untell(machine: Machine, name: string): void {
  rmSync(join(machine.scenarioDirectory, name), { force: true });
}

interface Request {
  readonly channel?: string;
  readonly version?: string;
}

interface UpdaterExit {
  /** The exit status, or null for an updater that a signal ended. */
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface StartedUpdater {
  /** The process group the updater and everything it runs are in. */
  readonly processGroup: number;
  readonly exited: Promise<UpdaterExit>;
}

const runningUpdaters = new Set<StartedUpdater>();

// A test that fails between a start and its exit leaves an updater running. It is ended here, before the hook of
// support.ts removes the directories it runs over: hooks run last defined first, and that one was defined on import.
afterEach(async () => {
  const leftRunning = [...runningUpdaters];
  for (const { processGroup } of leftRunning) {
    try {
      process.kill(-processGroup, 'SIGKILL');
    } catch (error) {
      // An updater that has exited, whose exit is yet to be read.
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        throw error;
      }
    }
  }
  await Promise.allSettled(leftRunning.map((updater) => updater.exited));
});

/**
 * Start the updater as one of its units does: the subcommand as its one
 * argument, and what it is to do in its environment. It is started in a
 * process group of its own, which a scenario that cuts a run short ends whole.
 */
function startUpdater(
  machine: Machine,
  subcommand: string,
  request: Request = {},
  environment: Readonly<Record<string, string>> = {}
): StartedUpdater {
  // Each start finds the updater of the package that is installed, whatever an install put in its place.
  writeFileSync(machine.updaterPath, textOf(readUsualPackage().dataFiles, UPDATER_PATH));
  const child = spawn(
    POSIX_SHELL,
    [
      '-c',
      'printf \'%s\\n\' "$$" > "$DW_TEST_ROOT/updater-process-group"; exec "$0" "$@"',
      POSIX_SHELL,
      machine.updaterPath,
      subcommand,
    ],
    {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: `${join(machine.root, 'bin')}:${process.env['PATH'] ?? ''}`,
        DW_TEST_ROOT: machine.root,
        DW_TEST_REAL_DPKG: execFileSync('sh', ['-c', 'command -v dpkg']).toString('utf-8').trim(),
        DW_UPDATE_STATE_DIR: machine.stateDirectory,
        DW_UPDATE_REQUEST_DIR: machine.requestDirectory,
        DW_UPDATE_HEALTH_FILE: machine.healthFile,
        DW_UPDATE_SOURCES_FILE: machine.sourcesFile,
        DW_UPDATE_APT_ARCHIVES_DIR: machine.archivesDirectory,
        DW_UPDATE_SH: POSIX_SHELL,
        DW_UPDATE_VERIFY_SECONDS: '1',
        DW_UPDATE_POLL_SECONDS: '0.05',
        DW_UPDATE_DPKG_LOCK_SECONDS: '5',
        DW_UPDATE_LOCK_WAIT_SECONDS: '20',
        ...(request.channel === undefined ? {} : { DOORWAY_UPDATE_CHANNEL: request.channel }),
        ...(request.version === undefined ? {} : { DOORWAY_UPDATE_VERSION: request.version }),
        ...environment,
      },
    }
  );
  if (child.pid === undefined) {
    throw new Error('The updater could not be started.');
  }
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf-8');
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf-8');
  });
  const started: StartedUpdater = {
    processGroup: child.pid,
    exited: new Promise<UpdaterExit>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (status, signal) => {
        runningUpdaters.delete(started);
        resolve({ status, signal, stdout, stderr });
      });
    }),
  };
  runningUpdaters.add(started);
  return started;
}

function runUpdater(
  machine: Machine,
  subcommand: string,
  request: Request = {},
  environment: Readonly<Record<string, string>> = {}
): Promise<UpdaterExit> {
  return startUpdater(machine, subcommand, request, environment).exited;
}

const UPDATE_TO_NEXT: Request = { channel: 'stable', version: '0.3.0' };

/** Wait until something is so, looking again every few milliseconds. */
async function waitUntil(isSo: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + WAIT_MILLISECONDS;
  while (!isSo()) {
    if (Date.now() > deadline) {
      throw new Error(`Waited ${String(WAIT_MILLISECONDS)} ms for ${what}.`);
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MILLISECONDS));
  }
}

function statePathOf(machine: Machine): string {
  return join(machine.stateDirectory, 'state.json');
}

function readState(machine: Machine): UpdaterStateFile {
  return JSON.parse(readFileSync(statePathOf(machine), 'utf-8')) as UpdaterStateFile;
}

function readInstalled(machine: Machine): string {
  return readFileSync(join(machine.root, 'installed'), 'utf-8');
}

function readCalls(machine: Machine): readonly string[] {
  return readRecordedCalls(join(machine.root, 'calls'));
}

/** What each recorded call was for, in order. */
function stepsOf(calls: readonly string[]): readonly string[] {
  return calls.map((call) => {
    if (call.startsWith('dpkg --configure -a')) {
      return 'configure';
    }
    if (/^apt-cache .* madison /.test(call)) {
      return 'list';
    }
    if (/^apt-get .* update /.test(call)) {
      return 'read';
    }
    if (/^apt-get .* install -y --download-only imbue-doorway=/.test(call)) {
      return `fetch ${call.slice(call.lastIndexOf('=') + 1)}`;
    }
    if (/^apt-get .* download imbue-doorway=/.test(call)) {
      return `keep ${call.slice(call.lastIndexOf('=') + 1)}`;
    }
    if (/^apt-get .* install -y --allow-downgrades --reinstall \//.test(call)) {
      return 'put back';
    }
    if (/^apt-get .* install -y imbue-doorway=/.test(call)) {
      return `install ${call.slice(call.lastIndexOf('=') + 1)}`;
    }
    return call;
  });
}

const UPDATED_STEPS = ['configure', 'read', 'list', 'fetch 0.3.0', 'keep 0.2.0', 'install 0.3.0'] as const;

function isRunUnfinished(machine: Machine): boolean {
  return existsSync(join(machine.stateDirectory, 'unfinished'));
}

function readPreviousPackage(machine: Machine): string | null {
  const path = join(machine.stateDirectory, 'previous.deb');
  return existsSync(path) ? readFileSync(path, 'utf-8') : null;
}

function readHealth(machine: Machine): string | null {
  return existsSync(machine.healthFile) ? readFileSync(machine.healthFile, 'utf-8') : null;
}

/** Everything a run leaves on a machine but the times it happened at. */
function leftBy(machine: Machine): unknown {
  const state = readState(machine);
  expect(state.checked_at === null || TIME_PATTERN.test(state.checked_at)).toBe(true);
  expect(state.last_run?.started_at).toMatch(TIME_PATTERN);
  expect(state.last_run?.finished_at).toMatch(TIME_PATTERN);
  return {
    state: {
      ...state,
      checked_at: state.checked_at === null ? null : 'a time',
      last_run: { ...state.last_run, started_at: 'a time', finished_at: 'a time' },
    },
    installed: readInstalled(machine),
    previousPackage: readPreviousPackage(machine),
    health: readHealth(machine),
    isRunUnfinished: isRunUnfinished(machine),
    leftovers: readdirSync(machine.stateDirectory).sort(),
  };
}

const leftByUncutRuns = new Map<string, unknown>();

/**
 * What a run to the next version that nothing cuts short leaves, on a machine
 * made with the options given. Worked out once for each: nothing of it names
 * the machine it was read from.
 */
async function leftByAnUncutRun(options: MachineOptions = {}): Promise<unknown> {
  const key = JSON.stringify(options);
  if (!leftByUncutRuns.has(key)) {
    const uncut = makeMachine(options);
    await runUpdater(uncut, 'run', UPDATE_TO_NEXT);
    leftByUncutRuns.set(key, leftBy(uncut));
  }
  return leftByUncutRuns.get(key);
}

/** The request a run left unfinished, as the unit that takes it up at a boot reads it. */
function readUnfinishedRequest(machine: Machine): Request {
  const lines = readFileSync(join(machine.stateDirectory, 'unfinished'), 'utf-8').split('\n');
  expect(lines).toEqual([
    expect.stringMatching(/^DOORWAY_UPDATE_CHANNEL=[a-z]+$/),
    expect.stringMatching(/^DOORWAY_UPDATE_VERSION=/),
    '',
  ]);
  const version = lines[1]!.slice('DOORWAY_UPDATE_VERSION='.length);
  expect(version).toMatch(UPDATE_VERSION_PATTERN);
  return { channel: lines[0]!.slice('DOORWAY_UPDATE_CHANNEL='.length), version };
}

/** Put back the mark of the run to the next version, as an updater that was ended after it recorded the run's outcome leaves it. */
function leaveMarkOfEndedRun(machine: Machine): void {
  writeFileSync(
    join(machine.stateDirectory, 'unfinished'),
    'DOORWAY_UPDATE_CHANNEL=stable\nDOORWAY_UPDATE_VERSION=0.3.0\n'
  );
}

/** Run the update with a step of the scenario ending the updater, as a machine that loses power does. */
async function runCutShortAt(machine: Machine, step: string, request: Request = UPDATE_TO_NEXT): Promise<void> {
  tell(machine, `die-at-${step}`);
  const cut = await runUpdater(machine, 'run', request);
  expect(cut.signal).toBe('SIGKILL');
  expect(isRunUnfinished(machine)).toBe(true);
}

describe.skipIf(!CAN_RUN_UPDATER)('the updater of a machine', () => {
  describe('checking the channel', () => {
    it('reads the channel it is given, which the sources entry is made to name, and records its newest version', async () => {
      const machine = makeMachine();

      const exit = await runUpdater(machine, 'check', { channel: 'alpha' });

      expect(exit).toMatchObject({ status: 0, stderr: '' });
      expect(readFileSync(machine.sourcesFile, 'utf-8')).toBe(SOURCES_ENTRY.replace('Suites: stable', 'Suites: alpha'));
      expect(readdirSync(dirname(machine.sourcesFile))).toEqual(['imbue-doorway.sources']);
      const state = readState(machine);
      expect(state).toEqual({
        channel: 'alpha',
        installed_version: '0.2.0',
        candidate_version: '0.3.0',
        is_update_available: true,
        checked_at: expect.stringMatching(TIME_PATTERN),
        check_failure: null,
        activity: 'IDLE',
        last_run: null,
      });
      // The members the doorway reads, each always there (src/operations/update.ts).
      expect(Object.keys(state)).toEqual([
        'channel',
        'installed_version',
        'candidate_version',
        'is_update_available',
        'checked_at',
        'check_failure',
        'activity',
        'last_run',
      ]);
    });

    it("reads no repository of the machine but the doorway's own, and installs nothing", async () => {
      const machine = makeMachine();

      await runUpdater(machine, 'check', { channel: 'stable' });

      expect(readCalls(machine)).toEqual([
        'apt-get -o DPkg::Lock::Timeout=5 update ' +
          `-o Dir::Etc::sourcelist=${machine.sourcesFile} -o Dir::Etc::sourceparts=- ` +
          '-o APT::Get::List-Cleanup=0 -o APT::Update::Error-Mode=any ' +
          '-o Acquire::http::Timeout=20 -o Acquire::https::Timeout=20',
        `apt-cache -o Dir::Etc::sourcelist=${machine.sourcesFile} -o Dir::Etc::sourceparts=- ` +
          '-o Dir::Cache::pkgcache= -o Dir::Cache::srcpkgcache= madison imbue-doorway',
      ]);
      expect(readInstalled(machine)).toBe('ii \n0.2.0\n');
    });

    it('reads the channel the machine follows when it is given none', async () => {
      const machine = makeMachine();

      const exit = await runUpdater(machine, 'check');

      expect(exit.status).toBe(0);
      expect(readFileSync(machine.sourcesFile, 'utf-8')).toBe(SOURCES_ENTRY);
      expect(readState(machine)).toMatchObject({ channel: 'stable', candidate_version: '0.3.0' });
    });

    it.each([
      { index: ['0.1.0', '0.2.0'], candidate: '0.2.0', isAvailable: false },
      { index: ['0.1.0'], candidate: '0.1.0', isAvailable: false },
      { index: ['0.2.0', '0.10.0', '0.9.0'], candidate: '0.10.0', isAvailable: true },
      // A build that is no release sorts before the release it leads to, and after the release before it.
      { index: ['0.2.0~dev.20261201T101500.4f2a9c1b77de'], candidate: '0.2.0~dev.20261201T101500.4f2a9c1b77de', isAvailable: false },
      { index: ['0.2.0', '0.3.0~dev.20261201T101500.4f2a9c1b77de'], candidate: '0.3.0~dev.20261201T101500.4f2a9c1b77de', isAvailable: true },
      { index: [], candidate: null, isAvailable: false },
    ])('says whether the newest version of $index is newer than the one installed', async ({ index, candidate, isAvailable }) => {
      const machine = makeMachine({ index });

      await runUpdater(machine, 'check', { channel: 'stable' });

      expect(readState(machine)).toMatchObject({
        installed_version: '0.2.0',
        candidate_version: candidate,
        is_update_available: isAvailable,
        check_failure: null,
      });
    });

    it.each([
      {
        said: "Err:1 https://apt.imbuepackages.com/doorway/release stable InRelease\n  Could not resolve 'apt.imbuepackages.com'\nE: Failed to fetch https://apt.imbuepackages.com/doorway/release/dists/stable/InRelease  Could not resolve 'apt.imbuepackages.com'\n",
        failure: 'REPOSITORY_NOT_REACHED',
      },
      {
        said: 'W: GPG error: https://apt.imbuepackages.com/doorway/release stable InRelease: The following signatures were invalid: BADSIG 0123456789ABCDEF Imbue\nE: The repository is not signed.\n',
        failure: 'REPOSITORY_REFUSED',
      },
      { said: 'E: Something apt has never said before.\n', failure: 'REPOSITORY_NOT_REACHED' },
    ])('keeps the candidate it had when the index cannot be read, and records why ($failure)', async ({ said, failure }) => {
      const machine = makeMachine();
      await runUpdater(machine, 'check', { channel: 'stable' });
      tell(machine, 'update-says', said);

      const exit = await runUpdater(machine, 'check', { channel: 'stable' });

      // The state says what happened, so the unit that ran the check did not fail.
      expect(exit.status).toBe(0);
      expect(readState(machine)).toEqual({
        channel: 'stable',
        installed_version: '0.2.0',
        candidate_version: '0.3.0',
        is_update_available: true,
        checked_at: expect.stringMatching(TIME_PATTERN),
        check_failure: failure,
        activity: 'IDLE',
        last_run: null,
      });
    });

    it("reads the index again when another apt holds the lock on the machine's lists, which apt does not wait for", async () => {
      const machine = makeMachine();
      tell(machine, 'update-locked-once');

      const exit = await runUpdater(machine, 'check', { channel: 'stable' });

      expect(exit.status).toBe(0);
      expect(stepsOf(readCalls(machine))).toEqual(['read', 'read', 'list']);
      expect(readState(machine)).toMatchObject({
        candidate_version: '0.3.0',
        is_update_available: true,
        check_failure: null,
      });
    });

    it('keeps no candidate of the channel a machine was moved from, when the index of the new one cannot be read', async () => {
      const machine = makeMachine();
      await runUpdater(machine, 'check', { channel: 'stable' });
      expect(readState(machine)).toMatchObject({ candidate_version: '0.3.0', is_update_available: true });
      tell(machine, 'update-says', "E: Failed to fetch the index  Could not resolve 'apt.imbuepackages.com'\n");

      const exit = await runUpdater(machine, 'check', { channel: 'beta' });

      expect(exit.status).toBe(0);
      expect(readState(machine)).toMatchObject({
        channel: 'beta',
        candidate_version: null,
        is_update_available: false,
        check_failure: 'REPOSITORY_NOT_REACHED',
      });
    });

    it('records that the repository was not reached on a machine whose sources entry is gone', async () => {
      const machine = makeMachine();
      rmSync(machine.sourcesFile);

      const exit = await runUpdater(machine, 'check', { channel: 'beta' });

      expect(exit.status).toBe(0);
      expect(readState(machine)).toMatchObject({ channel: null, check_failure: 'REPOSITORY_NOT_REACHED' });
      expect(readCalls(machine)).toEqual([]);
    });

    it('records that the repository was not reached when the sources entry cannot be made to name the channel', async () => {
      const machine = makeMachine();
      // A directory where the entry is written before it is renamed into place: not even root writes a file over one.
      mkdirSync(`${machine.sourcesFile}.dpkg-tmp`);

      const exit = await runUpdater(machine, 'check', { channel: 'beta' });

      expect(exit.status).toBe(0);
      expect(exit.stdout).toContain(`${machine.sourcesFile} could not be written`);
      expect(readFileSync(machine.sourcesFile, 'utf-8')).toBe(SOURCES_ENTRY);
      expect(readState(machine)).toMatchObject({
        channel: 'stable',
        candidate_version: null,
        check_failure: 'REPOSITORY_NOT_REACHED',
        activity: 'IDLE',
      });
      expect(readCalls(machine)).toEqual([]);
    });

    it('keeps nothing of a state it cannot read back: a candidate that is no version, and a last run with no start', async () => {
      const machine = makeMachine();
      mkdirSync(machine.stateDirectory);
      // One member to a line, as the updater writes the file and reads it back.
      writeFileSync(
        statePathOf(machine),
        `${JSON.stringify(
          {
            channel: 'stable',
            installed_version: '0.2.0',
            candidate_version: '0.3.0 --allow-downgrades',
            is_update_available: true,
            checked_at: '2026-12-01T10:15:00Z',
            check_failure: null,
            activity: 'IDLE',
            last_run: {
              target_version: '0.3.0',
              from_version: '0.2.0',
              channel: 'stable',
              finished_at: '2026-12-01T10:16:00Z',
              outcome: 'UPDATED',
              reason: null,
              is_way_back_kept: true,
            },
          },
          null,
          2
        )}\n`
      );
      // A read of the index that fails keeps the candidate there was.
      tell(machine, 'update-says', 'E: Failed to fetch https://apt.imbuepackages.com/  Could not connect\n');

      const exit = await runUpdater(machine, 'check', { channel: 'stable' });

      expect(exit.status).toBe(0);
      expect(readState(machine)).toEqual({
        channel: 'stable',
        installed_version: '0.2.0',
        candidate_version: null,
        is_update_available: false,
        checked_at: expect.stringMatching(TIME_PATTERN),
        check_failure: 'REPOSITORY_NOT_REACHED',
        activity: 'IDLE',
        last_run: null,
      });
    });

    it('keeps the last run', async () => {
      const machine = makeMachine();
      await runUpdater(machine, 'run', UPDATE_TO_NEXT);
      const lastRun = readState(machine).last_run;

      await runUpdater(machine, 'check', { channel: 'beta' });

      expect(lastRun).toMatchObject({ outcome: 'UPDATED' });
      expect(readState(machine)).toMatchObject({ channel: 'beta', installed_version: '0.3.0', last_run: lastRun });
    });

    it.each(['nightly', 'stable beta', 'Stable', '../stable', 'stable\nURIs: https://example.com'])(
      'refuses a channel that is none of the three (%j), and reads nothing',
      async (channel) => {
        const machine = makeMachine();

        const exit = await runUpdater(machine, 'check', { channel });

        expect(exit.status).not.toBe(0);
        expect(readFileSync(machine.sourcesFile, 'utf-8')).toBe(SOURCES_ENTRY);
        expect(existsSync(statePathOf(machine))).toBe(false);
        expect(readCalls(machine)).toEqual([]);
      }
    );
  });

  describe('running an update', () => {
    it('installs the version asked for, and ends as updated once its doorway says it is up', async () => {
      const machine = makeMachine();

      const exit = await runUpdater(machine, 'run', UPDATE_TO_NEXT);

      expect(exit).toMatchObject({ status: 0, stderr: '' });
      expect(exit.stdout).toContain('the update to 0.3.0 ended as UPDATED');
      expect(stepsOf(readCalls(machine))).toEqual(UPDATED_STEPS);
      expect(readInstalled(machine)).toBe('ii \n0.3.0\n');
      expect(readState(machine)).toEqual({
        channel: 'stable',
        installed_version: '0.3.0',
        candidate_version: '0.3.0',
        is_update_available: false,
        checked_at: expect.stringMatching(TIME_PATTERN),
        check_failure: null,
        activity: 'IDLE',
        last_run: {
          target_version: '0.3.0',
          from_version: '0.2.0',
          channel: 'stable',
          started_at: expect.stringMatching(TIME_PATTERN),
          finished_at: expect.stringMatching(TIME_PATTERN),
          outcome: 'UPDATED',
          reason: null,
          is_way_back_kept: true,
        },
      });
      // The package that was installed before, kept for a later run to put back.
      expect(readPreviousPackage(machine)).toBe('package 0.2.0\n');
      expect(isRunUnfinished(machine)).toBe(false);
      expect(readdirSync(machine.stateDirectory).sort()).toEqual([
        'last.log',
        'lock',
        'previous.deb',
        'run.lock',
        'state.json',
      ]);
      expect(readFileSync(join(machine.stateDirectory, 'last.log'), 'utf-8')).toContain(
        'updating from 0.2.0 to 0.3.0 on stable'
      );
    });

    it("asks apt for exactly that version, waiting for dpkg's lock, and never to go back", async () => {
      const machine = makeMachine();

      await runUpdater(machine, 'run', UPDATE_TO_NEXT);

      const installs = readCalls(machine).filter((call) => call.includes(' install ') || call.includes(' download '));
      expect(installs).toEqual([
        'apt-get -o DPkg::Lock::Timeout=5 install -y --download-only imbue-doorway=0.3.0',
        'apt-get -o DPkg::Lock::Timeout=5 download imbue-doorway=0.2.0',
        'apt-get -o DPkg::Lock::Timeout=5 install -y imbue-doorway=0.3.0',
      ]);
    });

    it('has the disk hold what a run cut short by a loss of power is taken up from, before it installs', async () => {
      const machine = makeMachine();
      tell(machine, 'hold-at-install');

      const updater = startUpdater(machine, 'run', UPDATE_TO_NEXT);
      await waitUntil(() => existsSync(join(machine.scenarioDirectory, 'holding-at-install')), 'the install to start');
      const flushed = new Set(
        readRecordedCalls(join(machine.root, 'flushed')).map((path) => path.replace(/\.tmp\.[0-9]+$/, ''))
      );
      untell(machine, 'hold-at-install');
      await updater.exited;

      // Each file before it is renamed into place, and the directory the rename is in.
      expect([...flushed].sort()).toEqual(
        [
          machine.stateDirectory,
          join(machine.stateDirectory, 'health-before'),
          join(machine.stateDirectory, 'previous.fetching', 'imbue-doorway_0.2.0_amd64.deb'),
          join(machine.stateDirectory, 'state.json'),
          join(machine.stateDirectory, 'unfinished'),
        ].sort()
      );
    });

    it.each([
      { ending: 'UPDATED', scenario: null },
      { ending: 'FAILED', scenario: 'install-says' },
    ])(
      'leaves nothing of the doorway among the packages apt keeps, once it has ended as $ending',
      async ({ ending, scenario }) => {
        const machine = makeMachine();
        mkdirSync(machine.archivesDirectory);
        writeFileSync(join(machine.archivesDirectory, 'another-package_1.0_amd64.deb'), '');
        if (scenario !== null) {
          tell(machine, scenario, 'E: Could not get lock /var/lib/dpkg/lock-frontend.\n');
        }
        tell(machine, 'hold-at-install');
        const started = startUpdater(machine, 'run', UPDATE_TO_NEXT);
        await waitUntil(() => existsSync(join(machine.scenarioDirectory, 'holding-at-install')), 'the run to install');
        // apt installs the package from where its download left it.
        expect(readdirSync(machine.archivesDirectory).sort()).toEqual([
          'another-package_1.0_amd64.deb',
          'imbue-doorway_0.3.0_amd64.deb',
        ]);
        untell(machine, 'hold-at-install');

        await started.exited;

        expect(readState(machine)).toMatchObject({ last_run: { outcome: ending } });
        expect(readdirSync(machine.archivesDirectory)).toEqual(['another-package_1.0_amd64.deb']);
      }
    );

    it('runs from a copy of itself, since the package it installs replaces the file it was started from', async () => {
      const machine = makeMachine();
      const updater = readFileSync(machine.updaterPath, 'utf-8');

      const exit = await runUpdater(machine, 'run', UPDATE_TO_NEXT);

      expect(exit.status).toBe(0);
      // What the stand-in for the install left where the updater was.
      expect(readFileSync(machine.updaterPath, 'utf-8')).toBe('exit 97\n');
      expect(readFileSync(join(machine.requestDirectory, 'update.run'), 'utf-8')).toBe(updater);
    });

    it('sets the suite to the channel of the request before it reads the index', async () => {
      const machine = makeMachine();

      await runUpdater(machine, 'run', { channel: 'beta', version: '0.3.0' });

      expect(readFileSync(machine.sourcesFile, 'utf-8')).toContain('Suites: beta\n');
      expect(readState(machine)).toMatchObject({ channel: 'beta', last_run: { channel: 'beta', outcome: 'UPDATED' } });
    });

    it('fails, having changed nothing, for a version the index does not hold', async () => {
      const machine = makeMachine();

      const exit = await runUpdater(machine, 'run', { channel: 'stable', version: '0.4.0' });

      expect(exit.status).toBe(1);
      expect(stepsOf(readCalls(machine))).toEqual(['configure', 'read', 'list']);
      expect(readInstalled(machine)).toBe('ii \n0.2.0\n');
      expect(readState(machine)).toMatchObject({
        installed_version: '0.2.0',
        activity: 'IDLE',
        last_run: { target_version: '0.4.0', outcome: 'FAILED', reason: 'VERSION_NOT_FOUND', is_way_back_kept: false },
      });
      expect(isRunUnfinished(machine)).toBe(false);
    });

    it('fails, having changed nothing, for a version that is not newer than the one installed', async () => {
      const machine = makeMachine();

      const exit = await runUpdater(machine, 'run', { channel: 'stable', version: '0.1.0' });

      expect(exit.status).toBe(1);
      expect(stepsOf(readCalls(machine))).toEqual(['configure', 'read', 'list']);
      expect(readState(machine)).toMatchObject({
        installed_version: '0.2.0',
        last_run: { target_version: '0.1.0', from_version: '0.2.0', outcome: 'FAILED', reason: 'NOT_NEWER' },
      });
    });

    it('fails, having changed nothing, when the repository cannot be reached', async () => {
      const machine = makeMachine();
      await runUpdater(machine, 'check', { channel: 'stable' });
      tell(machine, 'update-says', "E: Failed to fetch https://apt.imbuepackages.com/  Could not connect\n");

      const exit = await runUpdater(machine, 'run', UPDATE_TO_NEXT);

      expect(exit.status).toBe(1);
      expect(stepsOf(readCalls(machine)).slice(2)).toEqual(['configure', 'read']);
      expect(readState(machine)).toMatchObject({
        installed_version: '0.2.0',
        candidate_version: '0.3.0',
        check_failure: 'REPOSITORY_NOT_REACHED',
        activity: 'IDLE',
        last_run: { outcome: 'FAILED', reason: 'REPOSITORY_NOT_REACHED' },
      });
      expect(isRunUnfinished(machine)).toBe(false);
    });

    it('fails, with the doorway it had still running, when the package does not match its index', async () => {
      const machine = makeMachine();
      tell(machine, 'download-only-says', 'E: Failed to fetch https://apt.imbuepackages.com/x.deb  Hash Sum mismatch\n');

      const exit = await runUpdater(machine, 'run', UPDATE_TO_NEXT);

      expect(exit.status).toBe(1);
      expect(stepsOf(readCalls(machine))).toEqual(['configure', 'read', 'list', 'fetch 0.3.0']);
      expect(readHealth(machine)).toBe('0.2.0 SERVING -\n');
      expect(readState(machine)).toMatchObject({
        installed_version: '0.2.0',
        last_run: { outcome: 'FAILED', reason: 'REPOSITORY_REFUSED' },
      });
    });

    it('fails, and puts nothing back, when the install fails before it changes anything', async () => {
      const machine = makeMachine();
      tell(machine, 'install-says', 'E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 4242\n');

      const exit = await runUpdater(machine, 'run', UPDATE_TO_NEXT);

      expect(exit.status).toBe(1);
      expect(stepsOf(readCalls(machine))).toEqual(UPDATED_STEPS);
      expect(readHealth(machine)).toBe('0.2.0 SERVING -\n');
      expect(readState(machine)).toMatchObject({
        installed_version: '0.2.0',
        last_run: { outcome: 'FAILED', reason: 'INSTALL_FAILED', is_way_back_kept: true },
      });
      expect(readFileSync(join(machine.stateDirectory, 'last.log'), 'utf-8')).toContain('Could not get lock');
    });

    it('puts the previous package back when the install fails part of the way', async () => {
      const machine = makeMachine();
      tell(machine, 'install-leaves-unconfigured');

      const exit = await runUpdater(machine, 'run', UPDATE_TO_NEXT);

      expect(exit.status).toBe(1);
      expect(stepsOf(readCalls(machine))).toEqual([...UPDATED_STEPS, 'put back']);
      expect(readCalls(machine).at(-1)).toBe(
        'apt-get -o DPkg::Lock::Timeout=5 -o Dir::Etc::sourcelist=/dev/null -o Dir::Etc::sourceparts=- ' +
          '-o Dir::Cache::pkgcache= -o Dir::Cache::srcpkgcache= ' +
          `install -y --allow-downgrades --reinstall ${join(machine.stateDirectory, 'previous.deb')}`
      );
      expect(readInstalled(machine)).toBe('ii \n0.2.0\n');
      expect(readState(machine)).toMatchObject({
        installed_version: '0.2.0',
        is_update_available: true,
        activity: 'IDLE',
        last_run: { outcome: 'ROLLED_BACK', reason: 'INSTALL_FAILED', is_way_back_kept: true },
      });
      expect(isRunUnfinished(machine)).toBe(false);
    });

    it('keeps a new doorway that is installed whole when apt fails over another package of the machine', async () => {
      const machine = makeMachine();
      tell(machine, 'another-package-cannot-be-configured');

      const exit = await runUpdater(machine, 'run', UPDATE_TO_NEXT);

      expect(exit.status).toBe(0);
      expect(stepsOf(readCalls(machine))).toEqual(UPDATED_STEPS);
      expect(readInstalled(machine)).toBe('ii \n0.3.0\n');
      expect(readState(machine)).toMatchObject({
        installed_version: '0.3.0',
        last_run: { outcome: 'UPDATED', reason: null },
      });
    });

    it('ends as gone back when apt fails over another package as it puts the previous one back whole', async () => {
      const machine = makeMachine({ healthAfter: { '0.2.0': '0.2.0 SERVING -' } });
      tell(machine, 'another-package-cannot-be-configured');

      const exit = await runUpdater(machine, 'run', UPDATE_TO_NEXT);

      expect(exit.status).toBe(1);
      expect(stepsOf(readCalls(machine))).toEqual([...UPDATED_STEPS, 'put back']);
      expect(readInstalled(machine)).toBe('ii \n0.2.0\n');
      expect(readState(machine)).toMatchObject({
        installed_version: '0.2.0',
        last_run: { outcome: 'ROLLED_BACK', reason: 'NOT_SERVING_AFTER_INSTALL' },
      });
    });

    it('puts the previous package back when the new doorway never says it is up', async () => {
      const machine = makeMachine({ healthAfter: { '0.2.0': '0.2.0 SERVING -' } });

      const exit = await runUpdater(machine, 'run', UPDATE_TO_NEXT);

      expect(exit.status).toBe(1);
      expect(stepsOf(readCalls(machine))).toEqual([...UPDATED_STEPS, 'put back']);
      expect(readInstalled(machine)).toBe('ii \n0.2.0\n');
      expect(readState(machine)).toMatchObject({
        installed_version: '0.2.0',
        last_run: {
          target_version: '0.3.0',
          from_version: '0.2.0',
          outcome: 'ROLLED_BACK',
          reason: 'NOT_SERVING_AFTER_INSTALL',
        },
      });
    });

    it('puts the previous package back from the copy it kept, when the repository no longer holds one', async () => {
      const machine = makeMachine({ healthAfter: { '0.2.0': '0.2.0 SERVING -' } });
      // The repository loses the previous version once the run has fetched its copy of it.
      tell(machine, 'hold-at-install');
      const started = startUpdater(machine, 'run', UPDATE_TO_NEXT);
      await waitUntil(() => existsSync(join(machine.scenarioDirectory, 'holding-at-install')), 'the run to install');
      rmSync(join(machine.scenarioDirectory, 'pool', '0.2.0'));
      untell(machine, 'hold-at-install');

      const exit = await started.exited;

      expect(exit.status).toBe(1);
      expect(stepsOf(readCalls(machine))).toEqual([...UPDATED_STEPS, 'put back']);
      expect(readInstalled(machine)).toBe('ii \n0.2.0\n');
      expect(readState(machine)).toMatchObject({
        last_run: { outcome: 'ROLLED_BACK', reason: 'NOT_SERVING_AFTER_INSTALL', is_way_back_kept: true },
      });
    });

    it('puts the previous package back when the new doorway serves no agent where the old one did', async () => {
      const machine = makeMachine({
        healthAfter: { '0.2.0': '0.2.0 SERVING -', '0.3.0': '0.3.0 NOT_SERVING GATEWAY_NOT_BUILT' },
      });

      await runUpdater(machine, 'run', UPDATE_TO_NEXT);

      expect(readInstalled(machine)).toBe('ii \n0.2.0\n');
      expect(readState(machine)).toMatchObject({
        last_run: { outcome: 'ROLLED_BACK', reason: 'NOT_SERVING_AFTER_INSTALL' },
      });
    });

    it('keeps a new doorway that serves no agent where the old one served none either', async () => {
      const machine = makeMachine({
        health: '0.2.0 NOT_SERVING PASSWORD_MISSING',
        healthAfter: { '0.3.0': '0.3.0 NOT_SERVING PASSWORD_MISSING' },
      });

      const exit = await runUpdater(machine, 'run', UPDATE_TO_NEXT);

      expect(exit.status).toBe(0);
      expect(readInstalled(machine)).toBe('ii \n0.3.0\n');
      expect(readState(machine)).toMatchObject({ last_run: { outcome: 'UPDATED', reason: null } });
    });

    it('keeps a new doorway that serves no agent on a machine whose doorway was not running before', async () => {
      const machine = makeMachine({
        health: null,
        healthAfter: { '0.3.0': '0.3.0 NOT_SERVING PASSWORD_MISSING' },
      });

      const exit = await runUpdater(machine, 'run', UPDATE_TO_NEXT);

      expect(exit.status).toBe(0);
      expect(stepsOf(readCalls(machine))).toEqual(UPDATED_STEPS);
      expect(readInstalled(machine)).toBe('ii \n0.3.0\n');
      expect(readState(machine)).toMatchObject({ last_run: { outcome: 'UPDATED', reason: null } });
    });

    it('fails with no way back when the previous package refuses the policy the new doorway left', async () => {
      const machine = makeMachine({ healthAfter: {} });
      tell(machine, 'rollback-says', "this machine's policy is in format 3, and imbue-doorway 0.2.0 knows none later than 2\n");

      const exit = await runUpdater(machine, 'run', UPDATE_TO_NEXT);

      expect(exit.status).toBe(1);
      expect(stepsOf(readCalls(machine))).toEqual([...UPDATED_STEPS, 'put back']);
      expect(readInstalled(machine)).toBe('ii \n0.3.0\n');
      expect(readState(machine)).toMatchObject({
        installed_version: '0.3.0',
        activity: 'IDLE',
        last_run: { outcome: 'FAILED', reason: 'NO_WAY_BACK', is_way_back_kept: true },
      });
      expect(isRunUnfinished(machine)).toBe(false);
    });

    it('fails with no way back when the previous doorway does not come up either', async () => {
      const machine = makeMachine({ healthAfter: {} });

      await runUpdater(machine, 'run', UPDATE_TO_NEXT);

      expect(readInstalled(machine)).toBe('ii \n0.2.0\n');
      expect(readState(machine)).toMatchObject({ last_run: { outcome: 'FAILED', reason: 'NO_WAY_BACK' } });
    });

    it('goes on with no way back from a version the repository does not hold, and says so', async () => {
      const machine = makeMachine({ index: ['0.3.0'], pool: ['0.3.0'] });
      // What an earlier run kept, which is the package of no version this machine could go back to now.
      mkdirSync(machine.stateDirectory);
      writeFileSync(join(machine.stateDirectory, 'previous.deb'), 'package 0.1.0\n');

      const exit = await runUpdater(machine, 'run', UPDATE_TO_NEXT);

      expect(exit.status).toBe(0);
      expect(stepsOf(readCalls(machine))).toEqual(UPDATED_STEPS);
      expect(readPreviousPackage(machine)).toBeNull();
      expect(readState(machine)).toMatchObject({
        installed_version: '0.3.0',
        last_run: { outcome: 'UPDATED', is_way_back_kept: false },
      });
    });

    it.each([
      {
        why: 'the repository could not be reached for it',
        said: 'E: Failed to fetch https://apt.imbuepackages.com/doorway/release/pool/x.deb  Could not connect\n',
        reason: 'REPOSITORY_NOT_REACHED',
      },
      {
        why: 'it does not match its index',
        said: 'E: Failed to fetch https://apt.imbuepackages.com/doorway/release/pool/x.deb  Hash Sum mismatch\n',
        reason: 'REPOSITORY_REFUSED',
      },
      { why: 'it could not be written', said: 'E: Write error - write (28: No space left on device)\n', reason: 'INSTALL_FAILED' },
    ])(
      'fails, having changed nothing, when the package of the version installed is listed and cannot be kept: $why',
      async ({ said, reason }) => {
        const machine = makeMachine();
        tell(machine, 'download-says', said);

        const exit = await runUpdater(machine, 'run', UPDATE_TO_NEXT);

        expect(exit.status).toBe(1);
        expect(stepsOf(readCalls(machine))).toEqual(UPDATED_STEPS.slice(0, -1));
        expect(readInstalled(machine)).toBe('ii \n0.2.0\n');
        expect(readState(machine)).toMatchObject({
          installed_version: '0.2.0',
          activity: 'IDLE',
          last_run: { outcome: 'FAILED', reason, is_way_back_kept: false },
        });
        expect(readPreviousPackage(machine)).toBeNull();
        expect(isRunUnfinished(machine)).toBe(false);
      }
    );

    it('fails with no way back when there is no previous package and the new doorway does not come up', async () => {
      const machine = makeMachine({ index: ['0.3.0'], pool: ['0.3.0'], healthAfter: {} });

      const exit = await runUpdater(machine, 'run', UPDATE_TO_NEXT);

      expect(exit.status).toBe(1);
      expect(stepsOf(readCalls(machine))).toEqual(UPDATED_STEPS);
      expect(readInstalled(machine)).toBe('ii \n0.3.0\n');
      expect(readState(machine)).toMatchObject({
        installed_version: '0.3.0',
        last_run: { outcome: 'FAILED', reason: 'NO_WAY_BACK', is_way_back_kept: false },
      });
    });

    it('goes straight to waiting for the doorway when the version asked for is installed, and keeps what the last check found', async () => {
      const machine = makeMachine({ installed: '0.3.0', health: '0.3.0 SERVING -', index: ['0.3.0', '0.4.0'] });
      await runUpdater(machine, 'check', { channel: 'alpha' });
      const checked = readState(machine);

      const exit = await runUpdater(machine, 'run', { channel: 'stable', version: '0.3.0' });

      expect(exit.status).toBe(0);
      expect(stepsOf(readCalls(machine)).slice(2)).toEqual(['configure']);
      expect(readState(machine)).toEqual({
        ...checked,
        last_run: {
          target_version: '0.3.0',
          from_version: '0.3.0',
          channel: 'stable',
          started_at: expect.stringMatching(TIME_PATTERN),
          finished_at: expect.stringMatching(TIME_PATTERN),
          outcome: 'UPDATED',
          reason: null,
          is_way_back_kept: false,
        },
      });
      expect(checked).toMatchObject({ channel: 'alpha', candidate_version: '0.4.0', is_update_available: true });
    });

    it.each([
      // dpkg 1.22, which Debian 13 has, names the program that holds the lock.
      'dpkg: error: dpkg frontend lock was locked by /usr/bin/dpkg process with pid 4242',
      'dpkg: error: dpkg frontend lock was locked by another process with pid 4242',
      'dpkg: error: dpkg status database is locked by another process',
    ])(
      'asks dpkg again to finish what it was in the middle of while another process holds its lock (%s)',
      async (saidOfTheLock) => {
        const machine = makeMachine();
        tell(machine, 'configure-locked-once', `${saidOfTheLock}\n`);

        const exit = await runUpdater(machine, 'run', UPDATE_TO_NEXT);

        expect(exit.status).toBe(0);
        expect(stepsOf(readCalls(machine))).toEqual(['configure', ...UPDATED_STEPS]);
      }
    );

    it.each([
      { channel: 'nightly', version: '0.3.0' },
      { channel: 'stable', version: '' },
      { channel: 'stable', version: 'v0.3.0' },
      { channel: 'stable', version: '0.3.0 --allow-downgrades' },
      { channel: 'stable', version: '0.3.0;reboot' },
      { channel: 'stable', version: `0.${'3'.repeat(63)}` },
      { version: '0.3.0' },
      { channel: 'stable' },
    ])('refuses a request that fits no pattern (%j), and writes nothing', async (request) => {
      const machine = makeMachine();

      const exit = await runUpdater(machine, 'run', request);

      expect(exit.status).not.toBe(0);
      expect(existsSync(machine.stateDirectory)).toBe(false);
      expect(readCalls(machine)).toEqual([]);
      expect(readFileSync(machine.sourcesFile, 'utf-8')).toBe(SOURCES_ENTRY);
    });

    it('accepts the longest version a request may name', async () => {
      const version = `0.${'3'.repeat(62)}`;
      const machine = makeMachine({ index: [version], healthAfter: { [version]: `${version} SERVING -` } });

      const exit = await runUpdater(machine, 'run', { channel: 'stable', version });

      expect(version).toHaveLength(64);
      expect(exit.status).toBe(0);
      expect(readState(machine)).toMatchObject({ installed_version: version, last_run: { outcome: 'UPDATED' } });
    });

    it('runs no program it is given a name for, and takes only its own subcommands', async () => {
      const machine = makeMachine();

      const exit = await runUpdater(machine, 'install', UPDATE_TO_NEXT);

      expect(exit.status).toBe(2);
      expect(readCalls(machine)).toEqual([]);
      expect(existsSync(machine.requestDirectory)).toBe(false);
    });
  });

  describe('taking up a run that was cut short', () => {
    it.each(['configure', 'update', 'download-only', 'download', 'install', 'install-done'])(
      'leaves, after a cut at %s, what a run that was never cut short leaves',
      async (step) => {
        const leftByUncut = await leftByAnUncutRun();
        const machine = makeMachine();
        await runCutShortAt(machine, step);

        const exit = await runUpdater(machine, 'run', readUnfinishedRequest(machine));

        expect(exit.status).toBe(0);
        expect(leftBy(machine)).toEqual(leftByUncut);
        expect(readState(machine)).toMatchObject({ last_run: { outcome: 'UPDATED', from_version: '0.2.0' } });
      }
    );

    it('keeps the time the run started at, and adds to its log', async () => {
      const machine = makeMachine();
      await runCutShortAt(machine, 'install');
      const startedAt = readState(machine).last_run?.started_at;
      expect(readState(machine)).toMatchObject({ activity: 'INSTALLING', last_run: { outcome: null } });

      await runUpdater(machine, 'run', readUnfinishedRequest(machine));

      expect(startedAt).toMatch(TIME_PATTERN);
      expect(readState(machine).last_run?.started_at).toBe(startedAt);
      const log = readFileSync(join(machine.stateDirectory, 'last.log'), 'utf-8');
      expect(log).toContain('updating from 0.2.0 to 0.3.0 on stable');
      expect(log).toContain('taking up the update to 0.3.0 again');
    });

    it('finishes an install that was cut after its package was unpacked, and waits for its doorway', async () => {
      const machine = makeMachine();
      tell(machine, 'install-leaves-unconfigured');
      await runCutShortAt(machine, 'install-unconfigured');
      expect(readInstalled(machine)).toBe('iF \n0.3.0\n');
      tell(machine, 'configure-finishes');

      const exit = await runUpdater(machine, 'run', readUnfinishedRequest(machine));

      expect(exit.status).toBe(0);
      // dpkg finished the install, so apt was asked for nothing more.
      expect(stepsOf(readCalls(machine))).toEqual([...UPDATED_STEPS, 'configure']);
      expect(readInstalled(machine)).toBe('ii \n0.3.0\n');
      expect(readState(machine)).toMatchObject({
        installed_version: '0.3.0',
        last_run: { outcome: 'UPDATED', from_version: '0.2.0', is_way_back_kept: true },
      });
    });

    it('puts the previous package back when the install that was cut cannot be finished', async () => {
      const machine = makeMachine();
      tell(machine, 'install-leaves-unconfigured');
      await runCutShortAt(machine, 'install-unconfigured');

      const exit = await runUpdater(machine, 'run', readUnfinishedRequest(machine));

      expect(exit.status).toBe(1);
      expect(stepsOf(readCalls(machine))).toEqual([...UPDATED_STEPS, 'configure', 'put back']);
      expect(readInstalled(machine)).toBe('ii \n0.2.0\n');
      expect(readState(machine)).toMatchObject({ last_run: { outcome: 'ROLLED_BACK', reason: 'INSTALL_FAILED' } });
    });

    it('installs the previous package again after a cut while the new one was being unpacked', async () => {
      const machine = makeMachine();
      tell(machine, 'unpack-is-cut-short');
      await runCutShortAt(machine, 'install-half-unpacked');
      expect(readInstalled(machine)).toBe('iHR \n0.2.0\n');
      // The boot starts the doorway of the files that are there, which are still the previous version's.
      writeFileSync(machine.healthFile, '0.2.0 SERVING -\n');

      const exit = await runUpdater(machine, 'run', readUnfinishedRequest(machine));

      expect(exit.status).toBe(1);
      expect(stepsOf(readCalls(machine))).toEqual([...UPDATED_STEPS, 'configure', 'put back']);
      // dpkg holds the previous version whole again, and not only a doorway of it that answers.
      expect(readInstalled(machine)).toBe('ii \n0.2.0\n');
      expect(readState(machine)).toMatchObject({ last_run: { outcome: 'ROLLED_BACK', reason: 'INSTALL_FAILED' } });
    });

    it.each(['rollback', 'rollback-done'])(
      'goes on putting the previous package back after a cut at %s, and does not install the new one again',
      async (step) => {
        const healthAfter = { '0.2.0': '0.2.0 SERVING -' };
        const leftByUncut = await leftByAnUncutRun({ healthAfter });
        const machine = makeMachine({ healthAfter });
        await runCutShortAt(machine, step);
        expect(readState(machine)).toMatchObject({
          activity: 'ROLLING_BACK',
          last_run: { outcome: null, reason: 'NOT_SERVING_AFTER_INSTALL' },
        });

        const exit = await runUpdater(machine, 'run', readUnfinishedRequest(machine));

        expect(exit.status).toBe(1);
        expect(stepsOf(readCalls(machine))).toEqual([...UPDATED_STEPS, 'put back', 'configure', 'put back']);
        expect(leftBy(machine)).toEqual(leftByUncut);
        expect(readState(machine)).toMatchObject({
          last_run: { outcome: 'ROLLED_BACK', reason: 'NOT_SERVING_AFTER_INSTALL' },
        });
      }
    );

    it('waits for the new doorway again after a cut while it waited, and then puts the previous package back', async () => {
      const healthAfter = { '0.2.0': '0.2.0 SERVING -' };
      const leftByUncut = await leftByAnUncutRun({ healthAfter });
      const machine = makeMachine({ healthAfter });
      const started = startUpdater(machine, 'run', UPDATE_TO_NEXT, { DW_UPDATE_VERIFY_SECONDS: '60' });
      await waitUntil(
        () => existsSync(statePathOf(machine)) && readState(machine).activity === 'VERIFYING',
        'the run to wait for the new doorway'
      );
      process.kill(-started.processGroup, 'SIGKILL');
      expect((await started.exited).signal).toBe('SIGKILL');

      const exit = await runUpdater(machine, 'run', readUnfinishedRequest(machine));

      expect(exit.status).toBe(1);
      expect(stepsOf(readCalls(machine))).toEqual([...UPDATED_STEPS, 'configure', 'put back']);
      expect(leftBy(machine)).toEqual(leftByUncut);
    });

    it('finds, at a boot, a run ended whose outcome was recorded before the cut, and does nothing more', async () => {
      const machine = makeMachine({ healthAfter: { '0.2.0': '0.2.0 SERVING -' } });
      await runUpdater(machine, 'run', UPDATE_TO_NEXT);
      const left = leftBy(machine);
      const calls = readCalls(machine);
      leaveMarkOfEndedRun(machine);

      const exit = await runUpdater(machine, 'resume', UPDATE_TO_NEXT);

      expect(exit.status).toBe(0);
      expect(readCalls(machine)).toEqual(calls);
      expect(leftBy(machine)).toEqual(left);
      expect(readState(machine)).toMatchObject({ last_run: { outcome: 'ROLLED_BACK' } });
    });

    it('makes a new run of a start for the request of a run that ended and whose mark was left', async () => {
      const machine = makeMachine({ healthAfter: { '0.2.0': '0.2.0 SERVING -' } });
      await runUpdater(machine, 'run', UPDATE_TO_NEXT);
      expect(readState(machine)).toMatchObject({ last_run: { outcome: 'ROLLED_BACK' } });
      const callCount = readCalls(machine).length;
      leaveMarkOfEndedRun(machine);
      writeFileSync(join(machine.scenarioDirectory, 'health-after', '0.3.0'), '0.3.0 SERVING -\n');

      const exit = await runUpdater(machine, 'run', UPDATE_TO_NEXT);

      expect(exit.status).toBe(0);
      expect(stepsOf(readCalls(machine).slice(callCount))).toEqual(UPDATED_STEPS);
      expect(readInstalled(machine)).toBe('ii \n0.3.0\n');
      expect(readState(machine)).toMatchObject({ last_run: { target_version: '0.3.0', outcome: 'UPDATED' } });
      expect(isRunUnfinished(machine)).toBe(false);
      const log = readFileSync(join(machine.stateDirectory, 'last.log'), 'utf-8');
      expect(log).not.toContain('taking up the update');
    });

    it('starts afresh for another version than the one left unfinished', async () => {
      const versions = [...USUAL_VERSIONS, '0.4.0'];
      const machine = makeMachine({
        index: versions,
        pool: versions,
        healthAfter: { '0.4.0': '0.4.0 SERVING -' },
      });
      await runCutShortAt(machine, 'download-only');

      const exit = await runUpdater(machine, 'run', { channel: 'stable', version: '0.4.0' });

      expect(exit.status).toBe(0);
      expect(readInstalled(machine)).toBe('ii \n0.4.0\n');
      expect(readState(machine)).toMatchObject({
        last_run: { target_version: '0.4.0', from_version: '0.2.0', outcome: 'UPDATED' },
      });
      expect(isRunUnfinished(machine)).toBe(false);
    });

    it('is left where it stopped by a check that comes before it is taken up', async () => {
      const machine = makeMachine({ healthAfter: { '0.2.0': '0.2.0 SERVING -' } });
      await runCutShortAt(machine, 'rollback');
      const lastRun = readState(machine).last_run;

      await runUpdater(machine, 'check', { channel: 'stable' });

      expect(readState(machine)).toMatchObject({ activity: 'ROLLING_BACK', candidate_version: '0.3.0', last_run: lastRun });
      expect(isRunUnfinished(machine)).toBe(true);
    });
  });

  describe('with another start of it under way', () => {
    it('runs one of two updates that are started at once', async () => {
      const machine = makeMachine();
      tell(machine, 'hold-at-update');
      const first = startUpdater(machine, 'run', UPDATE_TO_NEXT);
      await waitUntil(() => existsSync(join(machine.scenarioDirectory, 'holding-at-update')), 'the first run to read the index');

      const second = await runUpdater(machine, 'run', UPDATE_TO_NEXT);
      untell(machine, 'hold-at-update');
      const firstExit = await first.exited;

      expect(second.status).toBe(0);
      expect(second.stdout).toContain('an update is under way');
      expect(firstExit.status).toBe(0);
      expect(stepsOf(readCalls(machine))).toEqual(UPDATED_STEPS);
      expect(readState(machine)).toMatchObject({ installed_version: '0.3.0', last_run: { outcome: 'UPDATED' } });
    });

    it('does not check while an update runs', async () => {
      const machine = makeMachine();
      tell(machine, 'hold-at-download-only');
      const run = startUpdater(machine, 'run', UPDATE_TO_NEXT);
      await waitUntil(
        () => existsSync(join(machine.scenarioDirectory, 'holding-at-download-only')),
        'the run to download the package'
      );
      const stateBefore = readFileSync(statePathOf(machine), 'utf-8');

      const check = await runUpdater(machine, 'check', { channel: 'alpha' });
      const stateAfter = readFileSync(statePathOf(machine), 'utf-8');
      untell(machine, 'hold-at-download-only');
      const runExit = await run.exited;

      expect(check.status).toBe(0);
      expect(check.stdout).toContain('a check or an update is under way');
      expect(stateAfter).toBe(stateBefore);
      expect(JSON.parse(stateBefore)).toMatchObject({ activity: 'DOWNLOADING', last_run: { outcome: null } });
      expect(runExit.status).toBe(0);
      expect(stepsOf(readCalls(machine))).toEqual(UPDATED_STEPS);
      expect(readState(machine)).toMatchObject({ channel: 'stable' });
    });

    it('waits, before it updates, for a check that is under way', async () => {
      const machine = makeMachine();
      tell(machine, 'hold-at-update');
      const check = startUpdater(machine, 'check', { channel: 'stable' });
      await waitUntil(() => existsSync(join(machine.scenarioDirectory, 'holding-at-update')), 'the check to read the index');
      expect(readState(machine)).toMatchObject({ activity: 'CHECKING' });

      const run = startUpdater(machine, 'run', UPDATE_TO_NEXT);
      await waitUntil(() => existsSync(join(machine.stateDirectory, 'run.lock')), 'the run to be started');
      untell(machine, 'hold-at-update');
      const checkExit = await check.exited;
      const runExit = await run.exited;

      expect(checkExit.status).toBe(0);
      expect(runExit.status).toBe(0);
      expect(stepsOf(readCalls(machine))).toEqual(['read', 'list', ...UPDATED_STEPS]);
      expect(readState(machine)).toMatchObject({ installed_version: '0.3.0', last_run: { outcome: 'UPDATED' } });
    });

    it('gives up, having changed nothing, on a check that does not end in the time it waits for one', async () => {
      const machine = makeMachine();
      tell(machine, 'hold-at-update');
      const check = startUpdater(machine, 'check', { channel: 'stable' });
      await waitUntil(() => existsSync(join(machine.scenarioDirectory, 'holding-at-update')), 'the check to read the index');

      const runExit = await runUpdater(machine, 'run', UPDATE_TO_NEXT, { DW_UPDATE_LOCK_WAIT_SECONDS: '1' });
      untell(machine, 'hold-at-update');
      const checkExit = await check.exited;

      expect(runExit).toMatchObject({ status: 1, stderr: 'the check that is under way did not end\n' });
      expect(checkExit.status).toBe(0);
      expect(stepsOf(readCalls(machine))).toEqual(['read', 'list']);
      expect(readInstalled(machine)).toBe('ii \n0.2.0\n');
      expect(readState(machine)).toMatchObject({ installed_version: '0.2.0', activity: 'IDLE', last_run: null });
      expect(isRunUnfinished(machine)).toBe(false);
    });
  });
});
