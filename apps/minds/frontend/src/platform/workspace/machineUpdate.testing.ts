// Stand-ins for the machines a tracker reads the update of, for a test of
// what a window reads of a machine's own software and when, and the
// machine's part of a row, for a test of what is drawn from one.
// Deliberately NOT named *.test.ts so vitest does not collect it.

import type { DoorwayStatus } from "../machine/doorway";
import { machineUpdate, machineUpdateRun } from "../machine/fixtures.testing";
import type { MachineUpdate, MachineUpdateAnswer } from "../machine/operations";
import { refusalCodeOf } from "../machine/sender";
import type { ClientResult } from "../result";
import type { MachineUpdateRow } from "./machineUpdateRow";
import type { MachineUpdateSource } from "./machineUpdateTracker";

/** The operations of a doorway whose machine updates its own software. */
export const UPDATE_OPERATIONS = [
  "snapshot",
  "update",
  "update.check",
  "update.start",
];

/** The code of a read that did not reach a machine. */
export const MACHINE_NOT_REACHED = "MACHINE_NOT_REACHED";

/** The status of a doorway that names `operations`, installed at 0.2.0, with `overrides`. */
export function statusNaming(
  operations: string[],
  overrides: Partial<DoorwayStatus> = {},
): DoorwayStatus {
  return {
    doorway_version: "0.2.0",
    package_version: "0.2.0",
    latchkey_version: "3.27.0",
    generation: 2,
    role: "machine",
    operations,
    catalog_version: null,
    agent_listener: { state: "SERVING", reason: null },
    signed_listener: { state: "CLOSED" },
    credential_store: "READABLE",
    plugins: [],
    ...overrides,
  };
}

/** The machine's part of a row for a machine on 0.2.0 that read its channel,
 * found nothing newer and never ran an update, with `overrides`. */
export function machineUpdateRow(
  overrides: Partial<MachineUpdateRow> = {},
): MachineUpdateRow {
  return {
    installed_version: "0.2.0",
    candidate_version: "0.2.0",
    is_update_available: false,
    is_security_update: false,
    checked_at: "2026-12-01T10:00:00Z",
    check_failure: null,
    activity: "IDLE",
    last_run: null,
    is_run_notice_dismissed: false,
    pending_start_version: null,
    is_check_pending: false,
    reach: "REACHED",
    ...overrides,
  };
}

export function machineRefusal<T>(code: string, status = 502): ClientResult<T> {
  return {
    ok: false,
    status,
    body: { code, error: `A plain sentence about ${code}.`, detail: null },
    answeredBy: "upstream",
  };
}

/** What a machine on 0.2.0 holds while it installs 0.3.0. */
export function installing(activity = "INSTALLING"): MachineUpdate {
  return machineUpdate({
    candidate_version: "0.3.0",
    is_update_available: true,
    activity,
    last_run: machineUpdateRun({ finished_at: null, outcome: null }),
  });
}

/** What it holds once 0.3.0 is in place. */
export const UPDATED: MachineUpdate = machineUpdate({
  installed_version: "0.3.0",
  candidate_version: "0.3.0",
  last_run: machineUpdateRun(),
});

type Answered<T> = ClientResult<T> | Promise<ClientResult<T>>;

/** One workspace's machine as a test moves it. */
export interface StandInMachine {
  /** What its doorway says of itself; a refusal for one that cannot be asked. */
  status: ClientResult<DoorwayStatus>;
  /** What it holds of its update, which a read of it answers. */
  update: ClientResult<MachineUpdate>;
  /** What it answers a read with, for a test that holds the answer back;
   * what it holds, when not given. */
  read: Promise<ClientResult<MachineUpdate>> | null;
  /** What it answers a check and a start with; what it holds, when not given. */
  checked: Answered<MachineUpdateAnswer> | null;
  started: Answered<MachineUpdateAnswer> | null;
}

/** Machines that each hold `update` until a test says otherwise, as the
 * machine client reaches them: a status is kept once it answered, as the
 * client keeps it, and every request is recorded in `sent`. */
export function standInMachines(update: MachineUpdate = machineUpdate()) {
  const sent: string[] = [];
  const machines = new Map<string, StandInMachine>();
  const kept = new Map<string, ClientResult<DoorwayStatus>>();
  const machineOf = (workspaceId: string): StandInMachine => {
    let machine = machines.get(workspaceId);
    if (machine === undefined) {
      machine = {
        status: {
          ok: true,
          status: 200,
          body: statusNaming(UPDATE_OPERATIONS, {
            package_version: update.installed_version,
          }),
        },
        update: { ok: true, status: 200, body: update },
        read: null,
        checked: null,
        started: null,
      };
      machines.set(workspaceId, machine);
    }
    return machine;
  };
  const answered = (
    machine: StandInMachine,
  ): ClientResult<MachineUpdateAnswer> =>
    machine.update.ok
      ? { ok: true, status: 200, body: { update: machine.update.body } }
      : machine.update;
  const source: MachineUpdateSource = {
    doorway: {
      keptStatus: async (workspaceId) => {
        const held = kept.get(workspaceId);
        if (held !== undefined) return held;
        sent.push("status");
        const status = machineOf(workspaceId).status;
        if (status.ok || refusalCodeOf(status) === "NO_DOORWAY")
          kept.set(workspaceId, status);
        return status;
      },
      forgetStatus: (workspaceId) => {
        sent.push("forget");
        kept.delete(workspaceId);
      },
    },
    update: {
      read: async (workspaceId) => {
        sent.push("read");
        const machine = machineOf(workspaceId);
        return machine.read ?? machine.update;
      },
      check: async (workspaceId, channel) => {
        sent.push(`check ${channel}`);
        const machine = machineOf(workspaceId);
        return machine.checked ?? answered(machine);
      },
      start: async (workspaceId, channel, version) => {
        sent.push(`start ${channel} ${version}`);
        const machine = machineOf(workspaceId);
        return machine.started ?? answered(machine);
      },
    },
  };
  return {
    source,
    sent,
    machineOf,
    /** The machine as it holds `held` from now on. */
    holds: (workspaceId: string, held: MachineUpdate): void => {
      machineOf(workspaceId).update = { ok: true, status: 200, body: held };
    },
    /** The machine as one no read reaches from now on. */
    unreachable: (workspaceId: string): void => {
      machineOf(workspaceId).update = machineRefusal(MACHINE_NOT_REACHED);
    },
  };
}
