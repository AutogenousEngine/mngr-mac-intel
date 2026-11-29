import type { UiWorkspaceAutoUpdateOverride } from "../feed/messages";
import type { RequestResult } from "../result";
import type { ReleaseChannelName } from "./releaseChannel";
import type { GettingCurrent } from "./routes";
import type { WorkspaceUpdateRows } from "./updateTracker";

/** The update of the software a workspace's machine runs for its owner,
 * which is offered beside the workspace's own update and waits for nothing
 * of it. What the machine says of it is the `machine` member of the
 * workspace's row. */
export interface WorkspaceMachineUpdates {
  /** The owner opened the workspace's Updates page: a machine whose last
   * check is more than ten minutes old is asked to check again. */
  opened(workspaceId: string): void;
  /** Have the machine read which version its release channel is on, now. */
  check(workspaceId: string): Promise<RequestResult>;
  /** Start the update to `version`, which is the version the owner was
   * shown: the machine installs that one, whatever its channel moved to since. */
  start(workspaceId: string, version: string): Promise<RequestResult>;
  /** Put away the notice of how the machine's last update ended, in this
   * window alone. */
  dismissNotice(workspaceId: string): void;
}

/** Bringing a workspace up to the version its release channel is on. */
export interface WorkspaceUpdates {
  /** Every workspace's update row, composed from what its own routes and
   * the platform's own source say of it. */
  readonly rows: WorkspaceUpdateRows;
  /** How this platform's client gets current, which the row of a workspace
   * that is too new for it is explained with. */
  readonly gettingCurrent: GettingCurrent;
  /** Start an update now. `targetRef` names an exact version, branch or
   * ref; "" is the version the workspace's release channel is on, or, for a
   * workspace whose row the platform's own source hands over, the newest
   * release that source supports. */
  now(workspaceId: string, targetRef: string): Promise<RequestResult>;
  /** Arm an update for the next update window; `targetRef` as for `now`. */
  schedule(workspaceId: string, targetRef: string): Promise<RequestResult>;
  cancelSchedule(workspaceId: string): Promise<RequestResult>;
  /** Leave the workspace on its version until a newer release. */
  skip(workspaceId: string): Promise<RequestResult>;
  /** Open a chat in the workspace that asks for the AI account an update needs. */
  signIn(workspaceId: string): Promise<RequestResult>;
  /** Start an update of every workspace listed. */
  bulkNow(workspaceIds: readonly string[]): Promise<RequestResult>;
  /** Arm an update of every workspace listed for the next update window. */
  bulkSchedule(workspaceIds: readonly string[]): Promise<RequestResult>;
  /** Put away how the workspace's last update ended, or why it never started. */
  dismissOutcome(workspaceId: string): Promise<RequestResult>;
  /** Put away the note that the workspace was updated. */
  dismissNote(workspaceId: string): Promise<RequestResult>;
  /** Give the workspace its own auto-update setting, or put it back on the account's with null. */
  setAutoUpdate(
    workspaceId: string,
    override: UiWorkspaceAutoUpdateOverride | null,
  ): Promise<RequestResult>;
  /** Move the workspace to another release channel. It stays on its version
   * until that channel is on a newer one. */
  setReleaseChannel(
    workspaceId: string,
    channel: ReleaseChannelName,
  ): Promise<RequestResult>;
  readonly machine: WorkspaceMachineUpdates;
}
