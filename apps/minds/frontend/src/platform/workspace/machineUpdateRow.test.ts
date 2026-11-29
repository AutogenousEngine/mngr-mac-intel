import { describe, expect, it } from "vitest";
import { machineUpdate, machineUpdateRun } from "../machine/fixtures.testing";
import { UPDATE_OPERATIONS, statusNaming } from "./machineUpdate.testing";
import {
  composeMachineUpdateRow,
  isMachineUpdateRunning,
  isMachineUpdateServed,
} from "./machineUpdateRow";
import type { MachineUpdateParts } from "./machineUpdateRow";
import {
  DOORWAY_SECURITY_FLOOR_VERSION,
  isBelowDoorwaySecurityFloor,
} from "./updateRow";

const UPDATING = statusNaming(UPDATE_OPERATIONS);

/** What a row is composed from for a machine that answered, with `overrides`. */
function parts(
  overrides: Partial<MachineUpdateParts> = {},
): MachineUpdateParts {
  return {
    status: UPDATING,
    update: machineUpdate(),
    reach: "REACHED",
    pendingStartVersion: null,
    isCheckPending: false,
    dismissedRunStartedAt: null,
    ...overrides,
  };
}

describe("the security floor of a machine's own software", () => {
  it("is a release, which nothing is below yet", () => {
    expect(DOORWAY_SECURITY_FLOOR_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(isBelowDoorwaySecurityFloor("0.0.0")).toBe(false);
    expect(isBelowDoorwaySecurityFloor("0.1.0")).toBe(false);
  });

  it.each([
    ["0.2.9", "0.3.0", true],
    ["0.3.0", "0.3.0", false],
    ["0.3.1", "0.3.0", false],
    ["0.9.0", "1.0.0", true],
    ["1.0.0", "0.9.9", false],
    // Each number is compared as a number, and not as text.
    ["0.9.0", "0.10.0", true],
    ["0.10.0", "0.9.0", false],
    ["0.3.2", "0.3.10", true],
    ["2.0.0", "10.0.0", true],
  ])(
    "orders %s against a floor of %s number by number",
    (version, floor, isBelow) => {
      expect(isBelowDoorwaySecurityFloor(version, floor)).toBe(isBelow);
    },
  );

  it.each([
    "0.2.0~dev.20261201T101500.4f2a9c1b77de",
    "0.2.0+4f2a9c1b77de",
    "0.2",
    "v0.2.0",
    "0.2.0 ",
    "",
  ])("holds %j, which is no release, to no floor", (version) => {
    expect(isBelowDoorwaySecurityFloor(version, "9.9.9")).toBe(false);
  });

  it("refuses a floor that is no release", () => {
    expect(() => isBelowDoorwaySecurityFloor("0.2.0", "0.3")).toThrow();
  });
});

describe("a doorway's status and a machine's answer, as the row reads them", () => {
  it("says a machine updates its own software when its doorway names the update", () => {
    expect(isMachineUpdateServed(UPDATING)).toBe(true);
    expect(
      isMachineUpdateServed(statusNaming(["snapshot", "update.start"])),
    ).toBe(false);
    expect(isMachineUpdateServed(null)).toBe(false);
  });

  it.each([
    ["DOWNLOADING", true],
    ["INSTALLING", true],
    ["VERIFYING", true],
    ["ROLLING_BACK", true],
    ["IDLE", false],
    ["CHECKING", false],
    ["STALLED", false],
    // A word this build does not know is not acted on.
    ["REBOOTING", false],
  ])("reads %s as a run under way: %s", (activity, isRunning) => {
    expect(isMachineUpdateRunning(machineUpdate({ activity }))).toBe(isRunning);
  });

  it("reads no answer as no run", () => {
    expect(isMachineUpdateRunning(null)).toBe(false);
  });
});

describe("the machine's part of a workspace's update row", () => {
  it.each([
    [
      "the user's own computer",
      statusNaming(["snapshot", "catalog"], {
        role: "desktop",
        generation: null,
      }),
    ],
    [
      "a machine whose doorway is from before machines updated themselves",
      statusNaming(["snapshot", "requests"]),
    ],
  ])(
    "is none for %s, whose doorway does not name the update",
    (_name, doorway) => {
      expect(composeMachineUpdateRow(parts({ status: doorway }))).toBeNull();
    },
  );

  it("is none for a machine that runs no doorway, of which no status is kept", () => {
    expect(
      composeMachineUpdateRow(parts({ status: null, update: null })),
    ).toBeNull();
  });

  it("is none until a read of the machine has ended", () => {
    expect(
      composeMachineUpdateRow(parts({ update: null, reach: "UNREAD" })),
    ).toBeNull();
  });

  it("says what the machine said of itself", () => {
    const run = machineUpdateRun({
      outcome: "ROLLED_BACK",
      reason: "NOT_SERVING_AFTER_INSTALL",
    });
    const row = composeMachineUpdateRow(
      parts({
        update: machineUpdate({
          candidate_version: "0.3.0",
          is_update_available: true,
          check_failure: "REPOSITORY_NOT_REACHED",
          last_run: run,
        }),
      }),
    );

    expect(row).toEqual({
      installed_version: "0.2.0",
      candidate_version: "0.3.0",
      is_update_available: true,
      is_security_update: false,
      checked_at: "2026-12-01T10:15:00Z",
      check_failure: "REPOSITORY_NOT_REACHED",
      activity: "IDLE",
      last_run: run,
      is_run_notice_dismissed: false,
      pending_start_version: null,
      is_check_pending: false,
      reach: "REACHED",
    });
  });

  it("keeps a word of the machine's that this build does not know", () => {
    const row = composeMachineUpdateRow(
      parts({
        update: machineUpdate({
          check_failure: "PROXY_REFUSED",
          activity: "REBOOTING",
          last_run: machineUpdateRun({
            outcome: "PARTLY_UPDATED",
            reason: "DISK_FULL",
          }),
        }),
      }),
    );

    expect(row).toMatchObject({
      check_failure: "PROXY_REFUSED",
      activity: "REBOOTING",
      last_run: { outcome: "PARTLY_UPDATED", reason: "DISK_FULL" },
    });
  });

  it("takes the machine's word for whether a newer version is on offer, and orders none itself", () => {
    // The candidate sorts above the installed version, and the machine says it is no update.
    const held = composeMachineUpdateRow(
      parts({
        update: machineUpdate({
          candidate_version: "9.0.0",
          is_update_available: false,
        }),
      }),
    );
    // The candidate sorts below it, and the machine says it is one.
    const offered = composeMachineUpdateRow(
      parts({
        update: machineUpdate({
          candidate_version: "0.1.0",
          is_update_available: true,
        }),
      }),
    );

    expect(held?.is_update_available).toBe(false);
    expect(offered?.is_update_available).toBe(true);
  });

  it("offers no update the machine names no version for", () => {
    const row = composeMachineUpdateRow(
      parts({
        update: machineUpdate({
          candidate_version: null,
          is_update_available: true,
        }),
      }),
    );

    expect(row?.is_update_available).toBe(false);
  });

  it("says a machine that was never checked runs its version, and nothing of a check", () => {
    const row = composeMachineUpdateRow(
      parts({
        update: machineUpdate({
          channel: null,
          candidate_version: null,
          checked_at: null,
        }),
      }),
    );

    expect(row).toMatchObject({
      installed_version: "0.2.0",
      candidate_version: null,
      is_update_available: false,
      checked_at: null,
      last_run: null,
    });
  });

  it("says what only the window knows: a start and a check it sent that have no answer yet", () => {
    const row = composeMachineUpdateRow(
      parts({ pendingStartVersion: "0.3.0", isCheckPending: true }),
    );

    expect(row).toMatchObject({
      pending_start_version: "0.3.0",
      is_check_pending: true,
    });
  });

  it("marks the notice of the run the window put away, and of no other run", () => {
    const update = machineUpdate({ last_run: machineUpdateRun() });
    const dismissed = composeMachineUpdateRow(
      parts({ update, dismissedRunStartedAt: "2026-12-01T10:20:00Z" }),
    );
    const another = composeMachineUpdateRow(
      parts({ update, dismissedRunStartedAt: "2026-11-30T09:00:00Z" }),
    );
    const withoutRun = composeMachineUpdateRow(
      parts({ dismissedRunStartedAt: "2026-12-01T10:20:00Z" }),
    );

    expect(dismissed?.is_run_notice_dismissed).toBe(true);
    expect(another?.is_run_notice_dismissed).toBe(false);
    expect(withoutRun?.is_run_notice_dismissed).toBe(false);
  });

  it("keeps what the machine last said when a read did not reach it", () => {
    const row = composeMachineUpdateRow(parts({ reach: "NOT_REACHED" }));

    expect(row).toMatchObject({
      installed_version: "0.2.0",
      reach: "NOT_REACHED",
    });
  });

  it("says the version the kept status names for a machine that never answered about its update", () => {
    const row = composeMachineUpdateRow(
      parts({ update: null, reach: "NOT_REACHED" }),
    );

    expect(row).toMatchObject({
      installed_version: "0.2.0",
      candidate_version: null,
      is_update_available: false,
      activity: "IDLE",
      last_run: null,
      reach: "NOT_REACHED",
    });
  });

  it("says no version for such a machine whose status names none", () => {
    const row = composeMachineUpdateRow(
      parts({
        status: statusNaming(["update"], { package_version: null }),
        update: null,
        reach: "LOST_DURING_RUN",
      }),
    );

    expect(row).toMatchObject({
      installed_version: "",
      reach: "LOST_DURING_RUN",
    });
  });
});

describe("the update a machine below the security floor is asked to take", () => {
  /** The row of a machine on `installed` that is offered `candidate`, against a floor of 0.3.0. */
  function isSecurityUpdate(
    installed: string,
    candidate: string | null,
    isUpdateAvailable = true,
  ): boolean | undefined {
    return composeMachineUpdateRow(
      parts({
        update: machineUpdate({
          installed_version: installed,
          candidate_version: candidate,
          is_update_available: isUpdateAvailable,
        }),
      }),
      "0.3.0",
    )?.is_security_update;
  }

  it("is the one that takes a release older than the floor to the floor or past it", () => {
    expect(isSecurityUpdate("0.2.0", "0.3.0")).toBe(true);
    expect(isSecurityUpdate("0.2.9", "0.4.1")).toBe(true);
  });

  it("is none for a machine at the floor or past it", () => {
    expect(isSecurityUpdate("0.3.0", "0.4.0")).toBe(false);
    expect(isSecurityUpdate("1.0.0", "1.1.0")).toBe(false);
  });

  it("is none for a development build, which is held to no floor", () => {
    expect(
      isSecurityUpdate("0.2.0~dev.20261201T101500.4f2a9c1b77de", "0.3.0"),
    ).toBe(false);
  });

  it("is none while the machine is offered nothing", () => {
    expect(isSecurityUpdate("0.2.0", "0.3.0", false)).toBe(false);
    expect(isSecurityUpdate("0.2.0", null)).toBe(false);
  });

  it("is none for an update to a release that is itself older than the floor, which delivers no fix", () => {
    expect(isSecurityUpdate("0.2.0", "0.2.5")).toBe(false);
  });

  it("is none against the floor this build holds, which nothing is below", () => {
    const row = composeMachineUpdateRow(
      parts({
        update: machineUpdate({
          candidate_version: "0.3.0",
          is_update_available: true,
        }),
      }),
    );

    expect(row?.is_security_update).toBe(false);
  });
});
