// What each workspace's machine last said of the update of its own software,
// the reads that keep that current, and the two things a window asks of it:
// a check of its release channel, and the update itself
// (specs/web-desktop-consolidation/phase_10_machine_update.md, section 4.8).
//
// A machine is read with each read of its workspace's update row, and every
// `MACHINE_RUN_POLL_INTERVAL_MS` while it says an update is running. An
// update restarts what answers for the machine, so reads that go unanswered
// during one are expected: the row goes on showing the run for
// `MACHINE_RESTART_GRACE_MS` of them, and only then says the machine cannot
// be reached.
//
// A machine whose kept status names no update, or that runs no doorway, is
// asked for its status again every `MACHINE_STATUS_ASK_AGAIN_AFTER_MS`: the
// client keeps either answer for as long as the window lives, and a machine
// may come to update itself in that time.
//
// A machine reads its channel once a day by itself. A window asks it to read
// again when the machine follows another channel than its workspace, when it
// has not read for `MACHINE_CHECK_STALE_AFTER_MS`, and when the owner opens
// the workspace's Updates page on a check older than
// `MACHINE_CHECK_ON_OPEN_AFTER_MS`. A machine that names no channel once it
// has answered a check for its workspace's holds no entry for its repository,
// and is not asked again for following another.

import type { MachineClient } from "../machine/client";
import { NO_DOORWAY_CODE } from "../machine/doorway";
import type { DoorwayStatus } from "../machine/doorway";
import { MACHINE_UPDATE_CHANNELS } from "../machine/operations";
import type {
  MachineUpdate,
  MachineUpdateAnswer,
  MachineUpdateChannel,
} from "../machine/operations";
import { refusalCodeOf } from "../machine/sender";
import type { ClientResult, RequestResult } from "../result";
import {
  composeMachineUpdateRow,
  isMachineUpdateRunning,
  isMachineUpdateServed,
} from "./machineUpdateRow";
import type { MachineUpdateReach, MachineUpdateRow } from "./machineUpdateRow";
import { isLoginLapsed, refusalFailure } from "./refusals";

/** How often a machine is read while it says an update is running. */
export const MACHINE_RUN_POLL_INTERVAL_MS = 5_000;
/** How long reads that go unanswered during an update are expected for. */
export const MACHINE_RESTART_GRACE_MS = 180_000;
/** How old a machine's last check may be before a window asks for another
 * with nobody asking: a day and a half, since the machine checks daily. */
export const MACHINE_CHECK_STALE_AFTER_MS = 129_600_000;
/** How old a machine's last check may be before opening the workspace's
 * Updates page asks for another. A window also asks a machine to read one
 * channel no more often than this by itself. */
export const MACHINE_CHECK_ON_OPEN_AFTER_MS = 600_000;
/** How long a kept status that names no update is gone by before the machine
 * is asked for its status again. A machine is given a doorway, or one that
 * updates itself, while a window lives, and nothing else tells this client. */
export const MACHINE_STATUS_ASK_AGAIN_AFTER_MS = 300_000;

/** The code of a check or a start that was not sent because the machine
 * does not update itself, or was never read. */
export const MACHINE_UPDATE_NOT_OFFERED_CODE = "MACHINE_UPDATE_NOT_OFFERED";
/** The code of a check or a start that was not sent because neither the
 * workspace nor its machine names a release channel this build knows. */
export const NO_RELEASE_CHANNEL_CODE = "NO_RELEASE_CHANNEL";

/** The codes a machine that no longer serves the update answers its read with. */
const NOT_SERVED_CODES: ReadonlySet<string> = new Set([
  NO_DOORWAY_CODE,
  "NOT_FOUND",
  "OPERATION_NOT_SERVED",
]);

// A plain sentence for a log and for "See details", as a machine's own
// refusal carries one. A page words its message from the code.
const NOT_OFFERED_SENTENCE =
  "The machine does not update its own software, or was never read.";
const NO_CHANNEL_SENTENCE =
  "Neither the workspace nor its machine names a release channel.";

export type MachineUpdateSource = Pick<MachineClient, "update"> & {
  readonly doorway: Pick<
    MachineClient["doorway"],
    "keptStatus" | "forgetStatus"
  >;
};

export interface MachineUpdateTrackerDeps {
  /** The machine client; null on a tracker that reads no machine. */
  readonly machine: MachineUpdateSource | null;
  readonly now: () => Date;
  /** Calls `tick` after `milliseconds`, and answers how to call that off. */
  readonly schedule: (tick: () => void, milliseconds: number) => () => void;
  readonly isVisible: () => boolean;
  /** Whether anyone listens for rows: a run is followed only while someone does. */
  readonly isListening: () => boolean;
  /** Told of every change to a machine's part of a row. */
  readonly onChanged: () => void;
}

/** What is held of one workspace's machine. */
interface Machine {
  /** The doorway's status as this client keeps it; null until it answered,
   * and for a machine that runs no doorway. */
  status: DoorwayStatus | null;
  /** The machine's last answer about its update; null until it gave one. */
  update: MachineUpdate | null;
  /** Whether a read of the machine's update has ended, answered or not. */
  hasBeenRead: boolean;
  /** When reads of it began to go unanswered, by this window's clock; null
   * while the last one was answered. */
  unreachedSince: number | null;
  /** Whether an update was under way when they did. */
  wasRunningWhenLost: boolean;
  /** Whether such reads have gone unanswered for longer than an update
   * leaves a machine unanswering for. */
  isLostDuringRun: boolean;
  /** The release channel of the machine's workspace, as it was last named;
   * null when the workspace named none this build knows. */
  workspaceChannel: MachineUpdateChannel | null;
  pendingStartVersion: string | null;
  isCheckPending: boolean;
  /** The last check this window sent: when, and for which channel. */
  lastCheckSentAt: number;
  lastCheckChannel: MachineUpdateChannel | null;
  /** The channel of the last check the machine answered in this window;
   * null while it has answered none. */
  lastAnsweredCheckChannel: MachineUpdateChannel | null;
  /** Whether the owner opened the workspace's Updates page since the last
   * answered read looked at how old the machine's check is. */
  isOpenCheckOwed: boolean;
  dismissedRunStartedAt: string | null;
  /** The installed version the kept status was last read again for, so that
   * a status that goes on naming another version is read again once. */
  statusReadAgainFor: string | null;
  /** When a status that names no update was last seen as asked for, by this
   * window's clock; null while the kept status names the update. */
  unservedStatusAskedAt: number | null;
  /** How many answers of a start or a check were taken, which is what tells
   * a read that one of them overtook. */
  changesAnswered: number;
  reading: Promise<void> | null;
}

/** A channel a machine may follow, or null for any other word. */
export function machineUpdateChannelOf(
  channel: string | null | undefined,
): MachineUpdateChannel | null {
  return (MACHINE_UPDATE_CHANNELS as readonly string[]).includes(channel ?? "")
    ? (channel as MachineUpdateChannel)
    : null;
}

function isAnsweredAsNotServed(result: RequestResult): boolean {
  const code = refusalCodeOf(result);
  return code !== null && NOT_SERVED_CODES.has(code);
}

export class MachineUpdateTracker {
  private readonly machines = new Map<string, Machine>();
  private cancelPoll: (() => void) | null = null;

  constructor(private readonly deps: MachineUpdateTrackerDeps) {}

  /** The machine's part of a workspace's row, or null for a machine that
   * does not update itself, and for one no read of has ended. */
  rowOf(workspaceId: string): MachineUpdateRow | null {
    const machine = this.machines.get(workspaceId);
    return machine === undefined ? null : this.composed(machine);
  }

  /** Drop everything held of a workspace's machine. */
  forget(workspaceId: string): void {
    this.machines.delete(workspaceId);
    this.keepPolling();
  }

  /** Read a workspace's machine. `workspaceChannel` is the release channel
   * its workspace follows, when the caller has just read it. */
  read(workspaceId: string, workspaceChannel?: string | null): Promise<void> {
    if (this.deps.machine === null) return Promise.resolve();
    const machine = this.machineFor(workspaceId);
    if (workspaceChannel !== undefined)
      machine.workspaceChannel = machineUpdateChannelOf(workspaceChannel);
    if (machine.reading !== null) return machine.reading;
    const reading = this.readOnce(this.deps.machine, workspaceId, machine);
    machine.reading = reading;
    void reading.then(() => {
      machine.reading = null;
      this.keepPolling();
    });
    return reading;
  }

  /** The owner opened the workspace's Updates page. */
  opened(workspaceId: string): void {
    if (this.deps.machine === null) return;
    // A machine that has not answered yet is asked once it has.
    const machine = this.machineFor(workspaceId);
    machine.isOpenCheckOwed = true;
    this.checkWhenDue(workspaceId, machine);
  }

  /** Have the machine read which version its channel is on, now. */
  async check(workspaceId: string): Promise<RequestResult> {
    const machine = this.machines.get(workspaceId);
    if (machine === undefined || !isMachineUpdateServed(machine.status))
      return refusalFailure(
        NOT_OFFERED_SENTENCE,
        MACHINE_UPDATE_NOT_OFFERED_CODE,
      );
    const channel = this.channelToName(machine);
    if (channel === null)
      return refusalFailure(NO_CHANNEL_SENTENCE, NO_RELEASE_CHANNEL_CODE);
    return this.sendCheck(workspaceId, machine, channel);
  }

  /** Start the update to `version`, which is the one the owner was shown.
   * A start that was not answered is answered by what the machine then says:
   * a run to that version, or that version in place, is what was asked for. */
  async start(workspaceId: string, version: string): Promise<RequestResult> {
    const machine = this.machines.get(workspaceId);
    const source = this.deps.machine;
    if (
      source === null ||
      machine === undefined ||
      !isMachineUpdateServed(machine.status)
    )
      return refusalFailure(
        NOT_OFFERED_SENTENCE,
        MACHINE_UPDATE_NOT_OFFERED_CODE,
      );
    const channel = this.channelToName(machine);
    if (channel === null)
      return refusalFailure(NO_CHANNEL_SENTENCE, NO_RELEASE_CHANNEL_CODE);
    machine.pendingStartVersion = version;
    this.deps.onChanged();
    const result = await source.update.start(workspaceId, channel, version);
    machine.pendingStartVersion = null;
    if (this.machines.get(workspaceId) !== machine) return result;
    // Reads that went unanswered while the start was out were taken for an
    // update's. With the start failed and no run known, they are not.
    if (!result.ok && !isMachineUpdateRunning(machine.update)) {
      machine.wasRunningWhenLost = false;
      machine.isLostDuringRun = false;
    }
    await this.takeAnswered(source, workspaceId, machine, result);
    this.deps.onChanged();
    this.keepPolling();
    if (result.ok) return result;
    // A start that was refused, or whose answer was lost, says nothing of
    // what the machine is doing: another client's run, or this one after all.
    await this.readAfterStart(workspaceId, machine);
    const update = machine.update;
    const hasMachineTakenIt =
      this.machines.get(workspaceId) === machine &&
      machine.unreachedSince === null &&
      update !== null &&
      (update.installed_version === version ||
        (isMachineUpdateRunning(update) &&
          update.last_run?.target_version === version));
    return hasMachineTakenIt
      ? { ok: true, status: 200, body: { update } }
      : result;
  }

  /** Read the machine with a read that is sent now: one that is out was
   * sent before the start, and cannot say what the start did. */
  private async readAfterStart(
    workspaceId: string,
    machine: Machine,
  ): Promise<void> {
    await machine.reading;
    if (this.machines.get(workspaceId) === machine)
      await this.read(workspaceId);
  }

  /** Put away the notice of how the machine's last update ended. It is put
   * away in this window alone: the machine keeps no dismissal. */
  dismissNotice(workspaceId: string): void {
    const machine = this.machines.get(workspaceId);
    const lastRun = machine?.update?.last_run ?? null;
    if (machine === undefined || lastRun === null) return;
    machine.dismissedRunStartedAt = lastRun.started_at;
    this.deps.onChanged();
  }

  /** Follow each machine that says it is updating or checking, while someone
   * listens. A machine that has gone unanswered for longer than an update
   * restarts it for is read with its workspace's row again. */
  keepPolling(): void {
    const isNeeded =
      this.deps.isListening() &&
      [...this.machines.values()].some((machine) => this.isFollowed(machine));
    if (!isNeeded) {
      this.cancelPoll?.();
      this.cancelPoll = null;
      return;
    }
    if (this.cancelPoll !== null) return;
    this.cancelPoll = this.deps.schedule(() => {
      this.cancelPoll = null;
      if (this.deps.isVisible())
        for (const [workspaceId, machine] of this.machines)
          if (this.isFollowed(machine)) void this.read(workspaceId);
      this.keepPolling();
    }, MACHINE_RUN_POLL_INTERVAL_MS);
  }

  private machineFor(workspaceId: string): Machine {
    let machine = this.machines.get(workspaceId);
    if (machine === undefined) {
      machine = {
        status: null,
        update: null,
        hasBeenRead: false,
        unreachedSince: null,
        wasRunningWhenLost: false,
        isLostDuringRun: false,
        workspaceChannel: null,
        pendingStartVersion: null,
        isCheckPending: false,
        lastCheckSentAt: 0,
        lastCheckChannel: null,
        lastAnsweredCheckChannel: null,
        isOpenCheckOwed: false,
        dismissedRunStartedAt: null,
        statusReadAgainFor: null,
        unservedStatusAskedAt: null,
        changesAnswered: 0,
        reading: null,
      };
      this.machines.set(workspaceId, machine);
    }
    return machine;
  }

  private reachOf(machine: Machine): MachineUpdateReach | "UNREAD" {
    if (!machine.hasBeenRead) return "UNREAD";
    if (machine.unreachedSince === null) return "REACHED";
    if (!machine.wasRunningWhenLost) return "NOT_REACHED";
    // Reads that an update leaves unanswered are expected: the row goes on
    // showing the run.
    return machine.isLostDuringRun ? "LOST_DURING_RUN" : "REACHED";
  }

  private composed(machine: Machine): MachineUpdateRow | null {
    return composeMachineUpdateRow({
      status: machine.status,
      update: machine.update,
      reach: this.reachOf(machine),
      pendingStartVersion: machine.pendingStartVersion,
      isCheckPending: machine.isCheckPending,
      dismissedRunStartedAt: machine.dismissedRunStartedAt,
    });
  }

  /** Whether the machine is read every few seconds: while it says it is
   * updating or checking, and through the reads an update leaves unanswered. */
  private isFollowed(machine: Machine): boolean {
    const update = machine.update;
    if (update === null) return false;
    if (machine.unreachedSince !== null)
      return machine.wasRunningWhenLost && !machine.isLostDuringRun;
    return isMachineUpdateRunning(update) || update.activity === "CHECKING";
  }

  /** The channel a check or a start names: the workspace's, so that the
   * machine and the workspace move together, and the machine's own for a
   * workspace that names none. */
  private channelToName(machine: Machine): MachineUpdateChannel | null {
    return (
      machine.workspaceChannel ??
      machineUpdateChannelOf(machine.update?.channel)
    );
  }

  private async readOnce(
    source: MachineUpdateSource,
    workspaceId: string,
    machine: Machine,
  ): Promise<void> {
    const before = JSON.stringify(this.composed(machine));
    const isAnswered = await this.readInto(source, workspaceId, machine);
    if (this.machines.get(workspaceId) !== machine) return;
    if (JSON.stringify(this.composed(machine)) !== before)
      this.deps.onChanged();
    if (isAnswered) this.checkWhenDue(workspaceId, machine);
  }

  /** Read the machine's status, where none is kept, and its update. Answers
   * whether the machine answered about its update. */
  private async readInto(
    source: MachineUpdateSource,
    workspaceId: string,
    machine: Machine,
  ): Promise<boolean> {
    const status = await this.statusOf(source, workspaceId, machine);
    if (status.ok) machine.status = status.body;
    else if (refusalCodeOf(status) === NO_DOORWAY_CODE) machine.status = null;
    // A machine that could not be asked, and was never read, is one nothing
    // is known of: it has no part in the row.
    if (!isMachineUpdateServed(machine.status)) {
      machine.update = null;
      machine.hasBeenRead = false;
      this.noteReached(machine);
      return false;
    }
    const changesAnsweredBefore = machine.changesAnswered;
    const result: ClientResult<MachineUpdate> = status.ok
      ? await source.update.read(workspaceId)
      : status;
    if (this.machines.get(workspaceId) !== machine) return false;
    // A read this window's lapsed login kept from the machine is no word on
    // the machine: what is held of it stays as it was.
    if (!result.ok && isLoginLapsed(result)) return false;
    machine.hasBeenRead = true;
    if (result.ok) {
      // A start or a check that was answered since this read was sent said
      // what the machine held after it, so the read is the older of the two.
      if (machine.changesAnswered === changesAnsweredBefore)
        await this.take(source, workspaceId, machine, result.body);
      return true;
    }
    // Its doorway was replaced by one that does not update itself: the next
    // read asks for its status anew, and goes by that.
    if (isAnsweredAsNotServed(result)) source.doorway.forgetStatus(workspaceId);
    // The machine answered a start or a check since this read was sent, so
    // this read is no word on whether it can be reached now.
    if (machine.changesAnswered === changesAnsweredBefore)
      this.noteUnreached(machine);
    return false;
  }

  /** The machine's status as the client keeps it. A kept status that names
   * no update, and the kept answer of a machine that runs no doorway, is
   * dropped and asked for again once it is
   * `MACHINE_STATUS_ASK_AGAIN_AFTER_MS` old: the client keeps either for as
   * long as the window lives, and a machine may come to update itself in
   * that time. */
  private async statusOf(
    source: MachineUpdateSource,
    workspaceId: string,
    machine: Machine,
  ): Promise<ClientResult<DoorwayStatus>> {
    const kept = await source.doorway.keptStatus(workspaceId);
    const isUnserved = kept.ok
      ? !isMachineUpdateServed(kept.body)
      : refusalCodeOf(kept) === NO_DOORWAY_CODE;
    if (!isUnserved) {
      machine.unservedStatusAskedAt = null;
      return kept;
    }
    const nowMs = this.deps.now().getTime();
    if (machine.unservedStatusAskedAt === null) {
      machine.unservedStatusAskedAt = nowMs;
      return kept;
    }
    if (nowMs - machine.unservedStatusAskedAt < MACHINE_STATUS_ASK_AGAIN_AFTER_MS)
      return kept;
    machine.unservedStatusAskedAt = nowMs;
    source.doorway.forgetStatus(workspaceId);
    return source.doorway.keptStatus(workspaceId);
  }

  private noteUnreached(machine: Machine): void {
    const nowMs = this.deps.now().getTime();
    if (machine.unreachedSince === null) {
      machine.unreachedSince = nowMs;
      machine.wasRunningWhenLost =
        isMachineUpdateRunning(machine.update) ||
        machine.pendingStartVersion !== null;
    }
    machine.isLostDuringRun =
      machine.wasRunningWhenLost &&
      nowMs - machine.unreachedSince >= MACHINE_RESTART_GRACE_MS;
  }

  private noteReached(machine: Machine): void {
    machine.unreachedSince = null;
    machine.wasRunningWhenLost = false;
    machine.isLostDuringRun = false;
  }

  /** Keep what the machine said of its update. A run that has ended, and a
   * machine that runs another version than its kept status names, is one
   * whose doorway was replaced, which may name operations the one before
   * did not: the kept status is dropped and read again. */
  private async take(
    source: MachineUpdateSource,
    workspaceId: string,
    machine: Machine,
    update: MachineUpdate,
  ): Promise<void> {
    const hasRunEnded =
      isMachineUpdateRunning(machine.update) && !isMachineUpdateRunning(update);
    const keptVersion = machine.status?.package_version;
    const isStatusBehind =
      typeof keptVersion === "string" &&
      keptVersion !== update.installed_version &&
      machine.statusReadAgainFor !== update.installed_version;
    machine.update = update;
    this.noteReached(machine);
    if (!hasRunEnded && !isStatusBehind) return;
    machine.statusReadAgainFor = update.installed_version;
    source.doorway.forgetStatus(workspaceId);
    const status = await source.doorway.keptStatus(workspaceId);
    if (status.ok && this.machines.get(workspaceId) === machine)
      machine.status = status.body;
  }

  private async takeAnswered(
    source: MachineUpdateSource,
    workspaceId: string,
    machine: Machine,
    result: ClientResult<MachineUpdateAnswer>,
  ): Promise<void> {
    if (!result.ok) return;
    machine.changesAnswered += 1;
    await this.take(source, workspaceId, machine, result.body.update);
  }

  /** Ask the machine to read its channel when its last read of it is due
   * for one. A machine that is doing anything, or says a word for what it
   * is doing that this build does not know, is left alone. */
  private checkWhenDue(workspaceId: string, machine: Machine): void {
    const update = machine.update;
    if (update === null || machine.unreachedSince !== null) return;
    const isOpenCheckOwed = machine.isOpenCheckOwed;
    machine.isOpenCheckOwed = false;
    if (machine.isCheckPending || machine.pendingStartVersion !== null) return;
    if (update.activity !== "IDLE") return;
    const channel = this.channelToName(machine);
    if (channel === null) return;
    const nowMs = this.deps.now().getTime();
    const checkedAtMs =
      update.checked_at === null ? Number.NaN : Date.parse(update.checked_at);
    const checkAgeMs = Number.isNaN(checkedAtMs)
      ? Number.POSITIVE_INFINITY
      : nowMs - checkedAtMs;
    // A machine that names no channel once it has answered a check for this
    // one holds no entry for its repository to follow a channel by, and
    // another check leaves it so.
    const isUnableToFollow =
      update.channel === null && machine.lastAnsweredCheckChannel === channel;
    const isDue =
      (update.channel !== channel && !isUnableToFollow) ||
      checkAgeMs > MACHINE_CHECK_STALE_AFTER_MS ||
      (isOpenCheckOwed && checkAgeMs > MACHINE_CHECK_ON_OPEN_AFTER_MS);
    if (!isDue) return;
    // A check that did not leave the machine on the channel, or with a new
    // time, would otherwise be sent again with every read.
    const hasJustAsked =
      machine.lastCheckChannel === channel &&
      nowMs - machine.lastCheckSentAt < MACHINE_CHECK_ON_OPEN_AFTER_MS;
    if (hasJustAsked) return;
    void this.sendCheck(workspaceId, machine, channel);
  }

  private async sendCheck(
    workspaceId: string,
    machine: Machine,
    channel: MachineUpdateChannel,
  ): Promise<RequestResult> {
    const source = this.deps.machine;
    if (source === null)
      return refusalFailure(
        NOT_OFFERED_SENTENCE,
        MACHINE_UPDATE_NOT_OFFERED_CODE,
      );
    machine.isCheckPending = true;
    machine.lastCheckSentAt = this.deps.now().getTime();
    machine.lastCheckChannel = channel;
    this.deps.onChanged();
    const result = await source.update.check(workspaceId, channel);
    machine.isCheckPending = false;
    if (this.machines.get(workspaceId) !== machine) return result;
    if (result.ok) machine.lastAnsweredCheckChannel = channel;
    await this.takeAnswered(source, workspaceId, machine, result);
    this.deps.onChanged();
    this.keepPolling();
    return result;
  }
}
