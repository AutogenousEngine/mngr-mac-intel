// The machine's part of a workspace's update row: the update of the software
// the workspace's machine runs for its owner, which the machine installs
// itself when its owner asks
// (specs/web-desktop-consolidation/phase_10_machine_update.md, section 4.8).
//
// The machine says what it runs, what its release channel is on and how its
// last update went, and whether a newer version is on offer: no client orders
// two versions. What a client adds is the one release floor, which says
// which machines must take a release, and what only this window knows.

import type { DoorwayStatus } from "../machine/doorway";
import type { MachineUpdate, MachineUpdateRun } from "../machine/operations";
import {
  DOORWAY_SECURITY_FLOOR_VERSION,
  isBelowDoorwaySecurityFloor,
} from "./updateRow";

/** The operation a doorway names when its machine updates its own software. */
const UPDATE_OPERATION = "update";

/** What a machine says it is doing while an update of its software runs. */
export const RUN_ACTIVITIES: ReadonlySet<string> = new Set([
  "DOWNLOADING",
  "INSTALLING",
  "VERIFYING",
  "ROLLING_BACK",
]);

/** Whether the machine says an update of its software is under way. */
export function isMachineUpdateRunning(update: MachineUpdate | null): boolean {
  return update !== null && RUN_ACTIVITIES.has(update.activity);
}

/** Whether a doorway's status says its machine updates its own software. */
export function isMachineUpdateServed(status: DoorwayStatus | null): boolean {
  return status !== null && status.operations.includes(UPDATE_OPERATION);
}

/** How the last read of a machine's update went. `LOST_DURING_RUN` is a
 * machine that has gone unread for longer than an update takes to restart
 * what answers for it, since a read during one. */
export type MachineUpdateReach = "REACHED" | "NOT_REACHED" | "LOST_DURING_RUN";

/** The machine's part of a workspace's update row. Each word the machine
 * names a state by is kept as it came: one this build does not know is shown
 * and not acted on. */
export interface MachineUpdateRow {
  /** The version the machine runs; "" when it has not said. */
  readonly installed_version: string;
  /** The version the machine's release channel was on when the machine last
   * read it; null when it never did. */
  readonly candidate_version: string | null;
  /** Whether the machine says that version is newer than the one it runs. */
  readonly is_update_available: boolean;
  /** Whether the machine runs a release older than the security floor, and
   * the version on offer is not one. */
  readonly is_security_update: boolean;
  /** When the machine last read its channel, as an ISO 8601 time; null when it never did. */
  readonly checked_at: string | null;
  /** The machine's word for why its last check failed; null when it read the channel. */
  readonly check_failure: string | null;
  /** The machine's word for what it is doing. */
  readonly activity: string;
  /** The last update the machine ran, or the one it is running; null when it never ran one. */
  readonly last_run: MachineUpdateRun | null;
  /** Whether this window put away the notice of how `last_run` ended. */
  readonly is_run_notice_dismissed: boolean;
  /** The version of a start this window sent that the machine has not
   * answered yet; null when none is out. */
  readonly pending_start_version: string | null;
  /** Whether a check this window asked for has not been answered yet. */
  readonly is_check_pending: boolean;
  readonly reach: MachineUpdateReach;
}

/** Everything the machine's part of a row is composed from. */
export interface MachineUpdateParts {
  /** The status this client keeps of the machine's doorway; null when it
   * holds none, and for a machine that runs no doorway. */
  readonly status: DoorwayStatus | null;
  /** The machine's last answer about its update; null when it gave none. */
  readonly update: MachineUpdate | null;
  /** How the last read went; `UNREAD` until one has ended. */
  readonly reach: MachineUpdateReach | "UNREAD";
  readonly pendingStartVersion: string | null;
  readonly isCheckPending: boolean;
  /** The start of the run whose notice this window put away, as the machine
   * named it; null when it put none away. */
  readonly dismissedRunStartedAt: string | null;
}

/** The machine's part of a workspace's update row; null for a machine whose
 * doorway does not name the update (the user's own computer, a machine that
 * runs no doorway, one from before machines updated themselves), and until a
 * read of the machine has ended: silence is not a reading. */
export function composeMachineUpdateRow(
  parts: MachineUpdateParts,
  floorVersion: string = DOORWAY_SECURITY_FLOOR_VERSION,
): MachineUpdateRow | null {
  const { status, update } = parts;
  if (status === null || !isMachineUpdateServed(status)) return null;
  if (parts.reach === "UNREAD") return null;
  const installedVersion =
    update?.installed_version ?? status.package_version ?? "";
  const candidateVersion = update?.candidate_version ?? null;
  // An update with no version to name is one no start could ask for.
  const offeredVersion =
    (update?.is_update_available ?? false) ? candidateVersion : null;
  const lastRun = update?.last_run ?? null;
  return {
    installed_version: installedVersion,
    candidate_version: candidateVersion,
    is_update_available: offeredVersion !== null,
    // Only an update that takes the machine past the floor is asked for as
    // one: a version that is itself below it does not deliver the fix.
    is_security_update:
      offeredVersion !== null &&
      isBelowDoorwaySecurityFloor(installedVersion, floorVersion) &&
      !isBelowDoorwaySecurityFloor(offeredVersion, floorVersion),
    checked_at: update?.checked_at ?? null,
    check_failure: update?.check_failure ?? null,
    activity: update?.activity ?? "IDLE",
    last_run: lastRun,
    is_run_notice_dismissed:
      lastRun !== null && lastRun.started_at === parts.dismissedRunStartedAt,
    pending_start_version: parts.pendingStartVersion,
    is_check_pending: parts.isCheckPending,
    reach: parts.reach,
  };
}
