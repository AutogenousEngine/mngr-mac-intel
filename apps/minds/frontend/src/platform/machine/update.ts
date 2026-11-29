import type { ClientResult } from "../result";
import type {
  MachineUpdate,
  MachineUpdateAnswer,
  MachineUpdateChannel,
  MachineUpdateCheckBody,
  MachineUpdateStartBody,
} from "./operations";
import { readAnswer } from "./sender";
import type { OperationSender } from "./sender";
import { isMachineUpdate, isMachineUpdateAnswer } from "./shapes";

/** The update of the software a workspace's machine runs for its owner,
 * which the machine installs itself when its owner asks
 * (specs/web-desktop-consolidation/phase_10_machine_update.md). Only a
 * machine whose doorway names these operations serves them. */
export interface MachineUpdates {
  /** What the machine holds of its update: the version it runs, what its
   * last check found and how its last run went. The machine answers from
   * its own files. */
  read(workspaceId: string): Promise<ClientResult<MachineUpdate>>;
  /** Have the machine read which version `channel` is on. It answers what
   * it then holds, after at most half a minute, with a check that is still
   * running then answered as running. */
  check(
    workspaceId: string,
    channel: MachineUpdateChannel,
  ): Promise<ClientResult<MachineUpdateAnswer>>;
  /** Start the update to `version` on `channel`. The machine answers at
   * once and the run goes on by itself. A second start for the version a run
   * is under way for answers that run, and one for another version is
   * refused with `UPDATE_IN_PROGRESS`. */
  start(
    workspaceId: string,
    channel: MachineUpdateChannel,
    version: string,
  ): Promise<ClientResult<MachineUpdateAnswer>>;
}

/** The `detail` of a refusal of an operation a machine does not serve, when
 * the machine can update its own software and would serve it once it has. */
export const MACHINE_CAN_UPDATE_DETAIL = "MACHINE_CAN_UPDATE";

/** `sender` reaches the machine's own doorway: no backend carries these out
 * for a machine that does not name them. */
export function createMachineUpdates(sender: OperationSender): MachineUpdates {
  return {
    read: async (workspaceId) =>
      readAnswer(await sender.read(workspaceId, "update"), isMachineUpdate),
    check: async (workspaceId, channel) => {
      const body: MachineUpdateCheckBody = { channel };
      return readAnswer(
        await sender.send(workspaceId, "update.check", body),
        isMachineUpdateAnswer,
      );
    },
    start: async (workspaceId, channel, version) => {
      const body: MachineUpdateStartBody = { channel, version };
      return readAnswer(
        await sender.send(workspaceId, "update.start", body),
        isMachineUpdateAnswer,
      );
    },
  };
}
