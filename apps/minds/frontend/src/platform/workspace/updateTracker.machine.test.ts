// The machine's part of a workspace's update row, as the tracker reads it
// with the workspace's own: which workspaces' machines are read, when, and
// what the row then holds.

import { describe, expect, it } from "vitest";
import { jsonResponse, settle } from "../../testing";
import { machineUpdate } from "../machine/fixtures.testing";
import type { MachineUpdate } from "../machine/operations";
import { refusalCodeOf } from "../machine/sender";
import type { JsonObject } from "../result";
import {
  UPDATED,
  installing,
  standInMachines,
  statusNaming,
} from "./machineUpdate.testing";
import {
  MACHINE_CHECK_ON_OPEN_AFTER_MS,
  MACHINE_RUN_POLL_INTERVAL_MS,
  MACHINE_UPDATE_NOT_OFFERED_CODE,
} from "./machineUpdateTracker";
import { createWorkspaceRoutes } from "./routes";
import { handedOverRowState, updateStateDocument } from "./updateState.testing";
import { WorkspaceUpdateTracker } from "./updateTracker";
import {
  everyPartWritten,
  recordingScheduler,
  workspaceFacts,
} from "./updateTracker.testing";

const AGENT = "agent-" + "d".repeat(8);
const OTHER = "agent-" + "e".repeat(8);
const STATUS = "/api/workspace/status";
const UPDATE = "/api/workspace/update";
const SETTINGS = updateStateDocument().settings as JsonObject;
/** A while after the machine of the fixtures last read its channel. */
const NOW_MS = Date.parse("2026-12-01T12:00:00Z");

/** A tracker over workspaces that follow `world.channel` and whose shells
 * answer while `world.isWorkspaceAnswering`, over machines that hold
 * `update`, with a clock, a scheduler and a page the test drives. */
function harness(update: MachineUpdate = machineUpdate()) {
  const world = {
    now: NOW_MS,
    isVisible: true,
    channel: "stable",
    compatibility: 1,
    isWorkspaceAnswering: true,
    asOf: 1_800_000_000,
  };
  const { scheduled, schedule } = recordingScheduler();
  const machines = standInMachines(update);
  const routes = createWorkspaceRoutes(
    () => async (path) => {
      if (!world.isWorkspaceAnswering) throw new Error("connection refused");
      const route = path.split("?")[0];
      if (route === STATUS)
        return jsonResponse({
          schema: 1,
          compatibility: world.compatibility,
          template_ref: "minds-v0.3.12",
          operations: ["update.read"],
        });
      if (route === UPDATE) {
        world.asOf += 1;
        return jsonResponse(
          updateStateDocument({
            as_of: world.asOf,
            settings: { ...SETTINGS, channel: world.channel },
          }),
        );
      }
      return jsonResponse({}, 404);
    },
    () => null,
    "UPDATE_APP",
    () => world.now,
  );
  const tracker = new WorkspaceUpdateTracker({
    routes,
    heldSettings: { write: async () => everyPartWritten() },
    startWorkspace: async () => ({ isStarted: true, failureDetail: "" }),
    now: () => new Date(world.now),
    schedule,
    isVisible: () => world.isVisible,
    machine: machines.source,
  });
  const changes = { count: 0 };
  /** Read `workspaceId` and its machine, and everything that follows by itself. */
  const read = async (workspaceId = AGENT): Promise<void> => {
    await tracker.sweep(workspaceId);
    await settle();
  };
  /** The machine's part of a workspace's row. */
  const machineRow = (workspaceId = AGENT) =>
    tracker.current().updates[workspaceId]?.machine;
  /** Run the waits of `milliseconds` that are over once that long has passed. */
  const pass = async (milliseconds: number): Promise<void> => {
    world.now += milliseconds;
    for (const entry of scheduled.filter(
      (waiting) => waiting.milliseconds === milliseconds,
    ))
      entry.tick();
    await settle();
  };
  return {
    tracker,
    world,
    machines,
    sent: machines.sent,
    scheduled,
    changes,
    read,
    machineRow,
    pass,
    listen: () =>
      tracker.subscribe(() => {
        changes.count += 1;
      }),
  };
}

describe("the machine's part of a row the tracker reads", () => {
  it("is read with the workspace's own row, and put beside it", async () => {
    const { tracker, sent, read, machineRow } = harness(
      machineUpdate({ candidate_version: "0.3.0", is_update_available: true }),
    );
    tracker.setFacts(workspaceFacts({ [AGENT]: {} }));

    await read();

    expect(sent).toEqual(["status", "read"]);
    expect(tracker.current().updates[AGENT]).toMatchObject({
      current_version: "minds-v0.3.12",
      release_channel: "stable",
    });
    expect(machineRow()).toMatchObject({
      installed_version: "0.2.0",
      candidate_version: "0.3.0",
      is_update_available: true,
      reach: "REACHED",
    });
  });

  it("is read again with each read of the workspace, by one request", async () => {
    const { tracker, sent, read } = harness();
    tracker.setFacts(workspaceFacts({ [AGENT]: {} }));

    await read();
    await read();
    await read();

    expect(sent).toEqual(["status", "read", "read", "read"]);
  });

  it("tells whoever listens when it moves, without the workspace's own row moving", async () => {
    const { tracker, machines, changes, read, machineRow, listen } = harness();
    tracker.setFacts(workspaceFacts({ [AGENT]: {} }));
    listen();
    // A workspace's first read tells whoever listens by itself.
    await read();
    const before = changes.count;

    machines.holds(
      AGENT,
      machineUpdate({ candidate_version: "0.3.0", is_update_available: true }),
    );
    await read();

    expect(machineRow()?.is_update_available).toBe(true);
    expect(changes.count).toBe(before + 1);
  });

  it("is null for a workspace whose machine does not update its own software", async () => {
    const { tracker, machines, sent, read, machineRow } = harness();
    machines.machineOf(AGENT).status = {
      ok: true,
      status: 200,
      body: statusNaming(["snapshot", "requests"]),
    };
    tracker.setFacts(workspaceFacts({ [AGENT]: {} }));

    await read();

    expect(sent).toEqual(["status"]);
    expect(machineRow()).toBeNull();
    expect(tracker.current().updates[AGENT]).toMatchObject({
      current_version: "minds-v0.3.12",
    });
  });

  it("is null, and nothing is read for it, on a tracker that is given no machine client", async () => {
    const routes = createWorkspaceRoutes(
      () => async (path) =>
        path.split("?")[0] === STATUS
          ? jsonResponse({
              schema: 1,
              template_ref: "minds-v0.3.12",
              operations: ["update.read"],
            })
          : jsonResponse(updateStateDocument()),
      () => null,
      "UPDATE_APP",
    );
    const tracker = new WorkspaceUpdateTracker({
      routes,
      heldSettings: { write: async () => everyPartWritten() },
      startWorkspace: async () => ({ isStarted: true, failureDetail: "" }),
    });
    tracker.setFacts(workspaceFacts({ [AGENT]: {} }));

    await tracker.sweep(AGENT);
    await settle();

    expect(tracker.current().updates[AGENT].machine).toBeNull();
    expect(refusalCodeOf(await tracker.machine.check(AGENT))).toBe(
      MACHINE_UPDATE_NOT_OFFERED_CODE,
    );
  });

  it("is null for a workspace whose row the platform's own source hands over, whose machine is not read", async () => {
    const { tracker, sent, machineRow } = harness();
    tracker.setFacts(
      workspaceFacts({ [AGENT]: { row_state: handedOverRowState() } }),
    );

    await tracker.sweep(AGENT);
    await settle();
    tracker.machine.opened(AGENT);
    await settle();

    expect(sent).toEqual([]);
    expect(machineRow()).toBeNull();
  });

  it("is dropped with a workspace the facts no longer name", async () => {
    const { tracker, machines, sent, read, machineRow } = harness();
    tracker.setFacts(workspaceFacts({ [AGENT]: {}, [OTHER]: {} }));
    await read();
    await read(OTHER);
    expect(machineRow(OTHER)).not.toBeNull();

    tracker.setFacts(workspaceFacts({ [AGENT]: {} }));
    tracker.setFacts(workspaceFacts({ [AGENT]: {}, [OTHER]: {} }));

    // The workspace is back as one no read of has ended, and so is its machine.
    expect(tracker.current().updates[OTHER]).toBeUndefined();
    sent.length = 0;
    await read(OTHER);
    expect(machineRow(OTHER)).not.toBeNull();
    expect(machines.sent).toEqual(["read"]);
  });

  it("is not read for a workspace this build is too old for", async () => {
    const { tracker, world, sent, read } = harness();
    world.compatibility = 99;
    tracker.setFacts(workspaceFacts({ [AGENT]: {} }));

    await read();

    expect(tracker.current().updates[AGENT]).toMatchObject({
      unknown_reason: "NEWER_WORKSPACE",
    });
    expect(sent).toEqual([]);
  });

  it("keeps the row it last gave, marked as not reached, for a machine that stops answering", async () => {
    const { tracker, machines, read, machineRow } = harness();
    tracker.setFacts(workspaceFacts({ [AGENT]: {} }));
    await read();

    machines.unreachable(AGENT);
    await read();

    expect(machineRow()).toMatchObject({
      installed_version: "0.2.0",
      reach: "NOT_REACHED",
    });
  });

  it("is still read for a workspace whose own routes did not answer", async () => {
    const { tracker, world, sent, read, machineRow } = harness();
    tracker.setFacts(workspaceFacts({ [AGENT]: {} }));
    await read();
    sent.length = 0;

    world.isWorkspaceAnswering = false;
    await read();

    expect(sent).toEqual(["read"]);
    expect(tracker.current().updates[AGENT].is_workspace_readable).toBe(false);
    expect(machineRow()).toMatchObject({ reach: "REACHED" });
  });
});

describe("the check that follows a change of the workspace's release channel", () => {
  it("is sent with the next read, for the channel the workspace now follows", async () => {
    const { tracker, world, machines, sent, read, machineRow } = harness();
    tracker.setFacts(workspaceFacts({ [AGENT]: {} }));
    await read();
    expect(sent).toEqual(["status", "read"]);

    // The owner moves the workspace to another channel, which the machine then reads.
    world.channel = "beta";
    machines.machineOf(AGENT).checked = {
      ok: true,
      status: 200,
      body: {
        update: machineUpdate({
          channel: "beta",
          candidate_version: "0.3.0",
          is_update_available: true,
        }),
      },
    };
    await read();

    expect(sent).toEqual(["status", "read", "read", "check beta"]);
    expect(tracker.current().updates[AGENT].release_channel).toBe("beta");
    expect(machineRow()).toMatchObject({
      candidate_version: "0.3.0",
      is_update_available: true,
    });
  });

  it("is not sent again once the machine follows that channel", async () => {
    const { tracker, world, machines, sent, read } = harness();
    tracker.setFacts(workspaceFacts({ [AGENT]: {} }));
    await read();
    world.channel = "beta";
    await read();
    machines.holds(AGENT, machineUpdate({ channel: "beta" }));

    // Past the time for which a window does not ask for one channel twice.
    world.now += MACHINE_CHECK_ON_OPEN_AFTER_MS + 1;
    await read();
    await read();

    expect(sent.filter((line) => line.startsWith("check"))).toEqual([
      "check beta",
    ]);
  });

  it("is not sent for a machine that already follows its workspace's channel", async () => {
    const { tracker, sent, read } = harness(
      machineUpdate({ channel: "stable" }),
    );
    tracker.setFacts(workspaceFacts({ [AGENT]: {} }));

    await read();
    await read();

    expect(sent.filter((line) => line.startsWith("check"))).toEqual([]);
  });

  it("names the workspace's channel in a start, too", async () => {
    const { tracker, world, sent, read } = harness(
      machineUpdate({
        channel: "alpha",
        candidate_version: "0.3.0",
        is_update_available: true,
      }),
    );
    world.channel = "alpha";
    tracker.setFacts(workspaceFacts({ [AGENT]: {} }));
    await read();

    const started = await tracker.machine.start(AGENT, "0.3.0");

    expect(started.ok).toBe(true);
    expect(sent).toEqual(["status", "read", "start alpha 0.3.0"]);
  });
});

describe("what a page asks of a machine through the tracker", () => {
  it("asks for a check when the owner opens the Updates page on a check more than ten minutes old", async () => {
    const { tracker, sent, read } = harness(
      machineUpdate({
        checked_at: new Date(NOW_MS - 3_600_000).toISOString(),
      }),
    );
    tracker.setFacts(workspaceFacts({ [AGENT]: {} }));
    await read();
    expect(sent).toEqual(["status", "read"]);

    tracker.machine.opened(AGENT);
    await settle();

    expect(sent).toEqual(["status", "read", "check stable"]);
  });

  it("asks for that check for a page that was opened before the facts named its workspace", async () => {
    const { tracker, sent, read } = harness(
      machineUpdate({
        checked_at: new Date(NOW_MS - 3_600_000).toISOString(),
      }),
    );

    tracker.machine.opened(AGENT);
    tracker.machine.opened(OTHER);
    // The other workspace's row is the platform's own source's, so its machine is not read here.
    tracker.setFacts(
      workspaceFacts({
        [AGENT]: {},
        [OTHER]: { row_state: handedOverRowState() },
      }),
    );
    await read();

    expect(sent).toEqual(["status", "read", "check stable"]);
  });

  it("follows a run the owner starts every five seconds while someone listens, and stops when it ends", async () => {
    const {
      tracker,
      machines,
      sent,
      scheduled,
      read,
      machineRow,
      pass,
      listen,
    } = harness(
      machineUpdate({ candidate_version: "0.3.0", is_update_available: true }),
    );
    tracker.setFacts(workspaceFacts({ [AGENT]: {} }));
    const stopListening = listen();
    await settle();
    await read();
    machines.machineOf(AGENT).started = {
      ok: true,
      status: 200,
      body: { update: installing("DOWNLOADING") },
    };

    await tracker.machine.start(AGENT, "0.3.0");
    machines.holds(AGENT, installing());
    sent.length = 0;
    await pass(MACHINE_RUN_POLL_INTERVAL_MS);

    expect(sent).toEqual(["read"]);
    expect(machineRow()?.activity).toBe("INSTALLING");

    machines.holds(AGENT, UPDATED);
    await pass(MACHINE_RUN_POLL_INTERVAL_MS);

    expect(machineRow()).toMatchObject({
      installed_version: "0.3.0",
      activity: "IDLE",
    });
    // The kept status was dropped at the run's end, and read again.
    expect(sent).toEqual(["read", "read", "forget", "status"]);
    expect(
      scheduled.filter(
        (waiting) => waiting.milliseconds === MACHINE_RUN_POLL_INTERVAL_MS,
      ),
    ).toEqual([]);
    stopListening();
  });

  it("stops following a run once nobody listens", async () => {
    const { tracker, scheduled, read, listen } = harness(installing());
    tracker.setFacts(workspaceFacts({ [AGENT]: {} }));
    const stopListening = listen();
    await settle();
    await read();
    const polls = () =>
      scheduled.filter(
        (waiting) => waiting.milliseconds === MACHINE_RUN_POLL_INTERVAL_MS,
      );
    expect(polls()).toHaveLength(1);

    stopListening();

    expect(polls()).toEqual([]);
  });

  it("puts a notice away in this window, on the row it draws from", async () => {
    const { tracker, read, machineRow } = harness(UPDATED);
    tracker.setFacts(workspaceFacts({ [AGENT]: {} }));
    await read();
    expect(machineRow()?.is_run_notice_dismissed).toBe(false);

    tracker.machine.dismissNotice(AGENT);

    expect(machineRow()?.is_run_notice_dismissed).toBe(true);
  });
});
