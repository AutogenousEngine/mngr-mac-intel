import { describe, expect, it } from "vitest";
import { settle } from "../../testing";
import { machineUpdate, machineUpdateRun } from "../machine/fixtures.testing";
import type { MachineUpdate, MachineUpdateAnswer } from "../machine/operations";
import { refusalCodeOf } from "../machine/sender";
import type { ClientResult } from "../result";
import {
  MACHINE_NOT_REACHED,
  UPDATED,
  UPDATE_OPERATIONS,
  installing,
  machineRefusal as refusal,
  standInMachines,
  statusNaming,
} from "./machineUpdate.testing";
import {
  MACHINE_CHECK_ON_OPEN_AFTER_MS,
  MACHINE_CHECK_STALE_AFTER_MS,
  MACHINE_RESTART_GRACE_MS,
  MACHINE_RUN_POLL_INTERVAL_MS,
  MACHINE_STATUS_ASK_AGAIN_AFTER_MS,
  MACHINE_UPDATE_NOT_OFFERED_CODE,
  MachineUpdateTracker,
  NO_RELEASE_CHANNEL_CODE,
} from "./machineUpdateTracker";
import { loginLapsedFailure } from "./refusals";
import { recordingScheduler } from "./updateTracker.testing";

const AGENT = "agent-" + "d".repeat(8);
const OTHER = "agent-" + "e".repeat(8);
/** A while after the machine of the fixtures last read its channel. */
const NOW_MS = Date.parse("2026-12-01T12:00:00Z");

/** A tracker over machines that answer what a test says, with every request
 * recorded and a clock, a scheduler and a page the test drives. */
function harness(update: MachineUpdate = machineUpdate()) {
  const clock = { now: NOW_MS, isVisible: true, isListening: true };
  const { scheduled, schedule } = recordingScheduler();
  const changes = { count: 0 };
  const machines = standInMachines(update);
  const tracker = new MachineUpdateTracker({
    machine: machines.source,
    now: () => new Date(clock.now),
    schedule,
    isVisible: () => clock.isVisible,
    isListening: () => clock.isListening,
    onChanged: () => {
      changes.count += 1;
    },
  });
  /** Let `milliseconds` pass, and run the poll that was waiting on them. */
  const pass = async (milliseconds: number): Promise<void> => {
    clock.now += milliseconds;
    for (const entry of [...scheduled]) entry.tick();
    await settle();
  };
  return {
    tracker,
    machine: machines.machineOf(AGENT),
    machineOf: machines.machineOf,
    holds: (held: MachineUpdate, workspaceId = AGENT) =>
      machines.holds(workspaceId, held),
    unreachable: (workspaceId = AGENT) => machines.unreachable(workspaceId),
    sent: machines.sent,
    scheduled,
    clock,
    changes,
    pass,
  };
}

/** An answer a test gives when it chooses to. */
function held<T>(): {
  readonly answer: Promise<ClientResult<T>>;
  readonly give: (result: ClientResult<T>) => void;
} {
  let give: (result: ClientResult<T>) => void = () => undefined;
  const answer = new Promise<ClientResult<T>>((resolve) => {
    give = resolve;
  });
  return { answer, give: (result) => give(result) };
}

/** A read of the machine and everything that follows it by itself. */
async function read(
  tracker: MachineUpdateTracker,
  channel?: string | null,
  workspaceId = AGENT,
): Promise<void> {
  await tracker.read(workspaceId, channel);
  await settle();
}

describe("a read of a machine's update", () => {
  it("asks the machine for its status once, and for its update each time", async () => {
    const { tracker, sent, changes } = harness();

    await read(tracker, "stable");
    await read(tracker, "stable");

    expect(sent).toEqual(["status", "read", "read"]);
    expect(tracker.rowOf(AGENT)).toMatchObject({
      installed_version: "0.2.0",
      is_update_available: false,
      reach: "REACHED",
    });
    // The second read found nothing new.
    expect(changes.count).toBe(1);
  });

  it("has no row for a machine until a read of it has ended", async () => {
    const { tracker } = harness();

    expect(tracker.rowOf(AGENT)).toBeNull();
    const reading = tracker.read(AGENT, "stable");
    expect(tracker.rowOf(AGENT)).toBeNull();
    await reading;

    expect(tracker.rowOf(AGENT)).not.toBeNull();
  });

  it("asks nothing more of a machine whose doorway does not name the update, and has no row for it", async () => {
    const { tracker, machine, sent } = harness();
    machine.status = {
      ok: true,
      status: 200,
      body: statusNaming(["snapshot", "requests"]),
    };

    await read(tracker, "stable");

    expect(sent).toEqual(["status"]);
    expect(tracker.rowOf(AGENT)).toBeNull();
  });

  it("has no row for a machine that runs no doorway", async () => {
    const { tracker, machine, sent } = harness();
    machine.status = refusal("NO_DOORWAY", 409);

    await read(tracker, "stable");
    await read(tracker, "stable");

    expect(sent).toEqual(["status"]);
    expect(tracker.rowOf(AGENT)).toBeNull();
  });

  it.each([
    ["whose doorway names no update", () => ({ ok: true as const, status: 200, body: statusNaming(["snapshot"]) })],
    ["that runs no doorway", () => refusal<never>("NO_DOORWAY", 409)],
  ])(
    "asks a machine %s for its status again five minutes on, and reads the update it then names",
    async (_what, statusBefore) => {
      const { tracker, machine, sent, clock } = harness();
      const statusAfter = machine.status;
      machine.status = statusBefore();
      await read(tracker, "stable");
      // The machine was given a doorway that updates itself meanwhile.
      machine.status = statusAfter;

      clock.now += MACHINE_STATUS_ASK_AGAIN_AFTER_MS - 1;
      await read(tracker, "stable");
      const sentBefore = [...sent];
      clock.now += 1;
      await read(tracker, "stable");

      expect(sentBefore).toEqual(["status"]);
      expect(sent).toEqual(["status", "forget", "status", "read"]);
      expect(tracker.rowOf(AGENT)).toMatchObject({ installed_version: "0.2.0", reach: "REACHED" });
    },
  );

  it("has no row for a machine that could not be asked and was never read, and asks again with the next read", async () => {
    const { tracker, machine, sent } = harness();
    machine.status = refusal(MACHINE_NOT_REACHED);

    await read(tracker, "stable");
    expect(tracker.rowOf(AGENT)).toBeNull();
    machine.status = {
      ok: true,
      status: 200,
      body: statusNaming(UPDATE_OPERATIONS),
    };
    await read(tracker, "stable");

    expect(sent).toEqual(["status", "status", "read"]);
    expect(tracker.rowOf(AGENT)).toMatchObject({ reach: "REACHED" });
  });

  it("is one request for callers that ask at the same moment", async () => {
    const { tracker, sent } = harness();

    await Promise.all([
      tracker.read(AGENT, "stable"),
      tracker.read(AGENT, "stable"),
    ]);

    expect(sent).toEqual(["status", "read"]);
  });

  it("reads nothing on a tracker that is given no machine client", async () => {
    const tracker = new MachineUpdateTracker({
      machine: null,
      now: () => new Date(NOW_MS),
      schedule: () => () => undefined,
      isVisible: () => true,
      isListening: () => true,
      onChanged: () => undefined,
    });

    await tracker.read(AGENT, "stable");
    tracker.opened(AGENT);

    expect(tracker.rowOf(AGENT)).toBeNull();
    expect(refusalCodeOf(await tracker.check(AGENT))).toBe(
      MACHINE_UPDATE_NOT_OFFERED_CODE,
    );
    expect(refusalCodeOf(await tracker.start(AGENT, "0.3.0"))).toBe(
      MACHINE_UPDATE_NOT_OFFERED_CODE,
    );
  });

  it("drops what it holds of a machine it is told to forget", async () => {
    const { tracker } = harness();
    await read(tracker, "stable");

    tracker.forget(AGENT);

    expect(tracker.rowOf(AGENT)).toBeNull();
  });
});

describe("a machine that does not answer a read", () => {
  it("keeps the row it last gave, marked as not reached at once", async () => {
    const { tracker, unreachable, changes } = harness();
    await read(tracker, "stable");

    unreachable();
    await read(tracker, "stable");

    expect(tracker.rowOf(AGENT)).toMatchObject({
      installed_version: "0.2.0",
      reach: "NOT_REACHED",
    });
    expect(changes.count).toBe(2);
  });

  it("reads as not reached from the version its status named, when it never answered about its update", async () => {
    const { tracker, unreachable } = harness();
    unreachable();

    await read(tracker, "stable");

    expect(tracker.rowOf(AGENT)).toMatchObject({
      installed_version: "0.2.0",
      candidate_version: null,
      reach: "NOT_REACHED",
    });
  });

  it("reads as not reached when its status, kept from before, cannot be read again", async () => {
    const { tracker, machine, sent } = harness(installing());
    await read(tracker, "stable");
    // The run ends, so the kept status is dropped, and the machine then stops answering.
    machine.update = { ok: true, status: 200, body: UPDATED };
    machine.status = refusal(MACHINE_NOT_REACHED);
    await read(tracker, "stable");
    sent.length = 0;

    await read(tracker, "stable");

    // The status could not be asked, so its update was not asked for either.
    expect(sent).toEqual(["status"]);
    expect(tracker.rowOf(AGENT)).toMatchObject({
      installed_version: "0.3.0",
      reach: "NOT_REACHED",
    });
  });

  it("is not taken for unreached by a read this window's lapsed login kept from it", async () => {
    const { tracker, machine, changes } = harness();
    await read(tracker, "stable");

    machine.update = loginLapsedFailure();
    await read(tracker, "stable");

    expect(tracker.rowOf(AGENT)).toMatchObject({
      installed_version: "0.2.0",
      reach: "REACHED",
    });
    expect(changes.count).toBe(1);
  });

  it("is not taken for unreached by a read that was sent before a check it has answered since", async () => {
    const { tracker, machine, scheduled } = harness();
    await read(tracker, "stable");
    const readBeforeTheCheck = held<MachineUpdate>();
    machine.read = readBeforeTheCheck.answer;
    const reading = tracker.read(AGENT);
    await settle();

    const checked = await tracker.check(AGENT);
    readBeforeTheCheck.give(refusal(MACHINE_NOT_REACHED));
    await reading;
    await settle();

    expect(checked.ok).toBe(true);
    expect(tracker.rowOf(AGENT)).toMatchObject({ reach: "REACHED" });
    expect(scheduled).toEqual([]);
  });

  it("is reached again by the next read it answers", async () => {
    const { tracker, unreachable, holds } = harness();
    await read(tracker, "stable");
    unreachable();
    await read(tracker, "stable");

    holds(machineUpdate());
    await read(tracker, "stable");

    expect(tracker.rowOf(AGENT)).toMatchObject({ reach: "REACHED" });
  });

  it("has its status asked for anew once it answers that it no longer serves the update", async () => {
    const { tracker, machine, sent } = harness();
    await read(tracker, "stable");
    machine.update = refusal("NOT_FOUND", 404);
    machine.status = {
      ok: true,
      status: 200,
      body: statusNaming(["snapshot"]),
    };

    await read(tracker, "stable");
    expect(tracker.rowOf(AGENT)).toMatchObject({ reach: "NOT_REACHED" });
    await read(tracker, "stable");

    expect(sent).toEqual(["status", "read", "read", "forget", "status"]);
    expect(tracker.rowOf(AGENT)).toBeNull();
  });
});

describe("when a window asks a machine to check its release channel", () => {
  it("asks when the machine follows another channel than its workspace, with the workspace's", async () => {
    const { tracker, sent } = harness(machineUpdate({ channel: "stable" }));

    await read(tracker, "beta");

    expect(sent).toEqual(["status", "read", "check beta"]);
  });

  it("keeps what the check answered, which is the machine on its new channel", async () => {
    const { tracker, machine, sent } = harness(
      machineUpdate({ channel: "stable" }),
    );
    machine.checked = {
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

    await read(tracker, "beta");

    expect(tracker.rowOf(AGENT)).toMatchObject({
      candidate_version: "0.3.0",
      is_update_available: true,
      is_check_pending: false,
    });
    expect(sent).toEqual(["status", "read", "check beta"]);
  });

  it("drops the answer of a read that was sent before the check and comes after its answer", async () => {
    const { tracker, machine } = harness();
    await read(tracker, "stable");
    const readBeforeTheCheck = held<MachineUpdate>();
    machine.read = readBeforeTheCheck.answer;
    const reading = tracker.read(AGENT);
    await settle();
    machine.checked = {
      ok: true,
      status: 200,
      body: {
        update: machineUpdate({
          candidate_version: "0.3.0",
          is_update_available: true,
        }),
      },
    };

    await tracker.check(AGENT);
    readBeforeTheCheck.give({ ok: true, status: 200, body: machineUpdate() });
    await reading;
    await settle();

    expect(tracker.rowOf(AGENT)).toMatchObject({
      candidate_version: "0.3.0",
      is_update_available: true,
    });
  });

  it("asks nothing of a machine on its workspace's channel that read it lately", async () => {
    const { tracker, sent } = harness();

    await read(tracker, "stable");

    expect(sent).toEqual(["status", "read"]);
  });

  it("asks a machine that was never checked", async () => {
    const { tracker, sent } = harness(
      machineUpdate({
        channel: null,
        candidate_version: null,
        checked_at: null,
      }),
    );

    await read(tracker, "stable");

    expect(sent).toEqual(["status", "read", "check stable"]);
  });

  it("asks a machine whose last check is more than a day and a half old, and not one checked since", async () => {
    const stale = harness(
      machineUpdate({
        checked_at: new Date(
          NOW_MS - MACHINE_CHECK_STALE_AFTER_MS - 1000,
        ).toISOString(),
      }),
    );
    const fresh = harness(
      machineUpdate({
        checked_at: new Date(
          NOW_MS - MACHINE_CHECK_STALE_AFTER_MS + 1000,
        ).toISOString(),
      }),
    );

    await read(stale.tracker, "stable");
    await read(fresh.tracker, "stable");

    expect(stale.sent).toEqual(["status", "read", "check stable"]);
    expect(fresh.sent).toEqual(["status", "read"]);
  });

  it("asks when the owner opens the Updates page on a check more than ten minutes old", async () => {
    const elevenMinutesAgo = new Date(
      NOW_MS - MACHINE_CHECK_ON_OPEN_AFTER_MS - 60_000,
    ).toISOString();
    const { tracker, sent } = harness(
      machineUpdate({ checked_at: elevenMinutesAgo }),
    );
    await read(tracker, "stable");
    expect(sent).toEqual(["status", "read"]);

    tracker.opened(AGENT);
    await settle();

    expect(sent).toEqual(["status", "read", "check stable"]);
  });

  it("asks nothing when the owner opens it on a check less than ten minutes old", async () => {
    const nineMinutesAgo = new Date(
      NOW_MS - MACHINE_CHECK_ON_OPEN_AFTER_MS + 60_000,
    ).toISOString();
    const { tracker, sent } = harness(
      machineUpdate({ checked_at: nineMinutesAgo }),
    );
    await read(tracker, "stable");

    tracker.opened(AGENT);
    await settle();

    expect(sent).toEqual(["status", "read"]);
  });

  it("asks once the machine has answered, for a page opened before it had", async () => {
    const elevenMinutesAgo = new Date(
      NOW_MS - MACHINE_CHECK_ON_OPEN_AFTER_MS - 60_000,
    ).toISOString();
    const { tracker, sent } = harness(
      machineUpdate({ checked_at: elevenMinutesAgo }),
    );

    tracker.opened(AGENT);
    await settle();
    expect(sent).toEqual([]);
    await read(tracker, "stable");

    expect(sent).toEqual(["status", "read", "check stable"]);
  });

  it("shows the check as under way until the machine has answered it", async () => {
    const { tracker, machine } = harness();
    await read(tracker, "stable");
    const checked = held<MachineUpdateAnswer>();
    machine.checked = checked.answer;

    const checking = tracker.check(AGENT);
    await settle();
    expect(tracker.rowOf(AGENT)?.is_check_pending).toBe(true);
    checked.give({ ok: true, status: 200, body: { update: machineUpdate() } });
    await checking;

    expect(tracker.rowOf(AGENT)?.is_check_pending).toBe(false);
  });

  it("does not ask the same channel again within ten minutes, when the machine did not take the check", async () => {
    // The machine goes on saying it follows `stable`, whatever it is asked.
    const { tracker, sent, clock } = harness(
      machineUpdate({ channel: "stable" }),
    );

    await read(tracker, "beta");
    await read(tracker, "beta");
    clock.now += MACHINE_CHECK_ON_OPEN_AFTER_MS - 1000;
    await read(tracker, "beta");
    expect(sent.filter((line) => line.startsWith("check"))).toEqual([
      "check beta",
    ]);

    clock.now += 2000;
    await read(tracker, "beta");

    expect(sent.filter((line) => line.startsWith("check"))).toEqual([
      "check beta",
      "check beta",
    ]);
  });

  it("asks a machine that goes on naming no channel once for its workspace's, and again for another", async () => {
    // A machine with no entry for its repository answers each check, and
    // follows no channel after it.
    const { tracker, sent, clock } = harness(
      machineUpdate({
        channel: null,
        candidate_version: null,
        check_failure: "REPOSITORY_NOT_REACHED",
      }),
    );

    await read(tracker, "stable");
    clock.now += MACHINE_CHECK_ON_OPEN_AFTER_MS + 1000;
    await read(tracker, "stable");
    expect(sent.filter((line) => line.startsWith("check"))).toEqual([
      "check stable",
    ]);

    await read(tracker, "beta");

    expect(sent.filter((line) => line.startsWith("check"))).toEqual([
      "check stable",
      "check beta",
    ]);
  });

  it("asks a machine that names no channel again when its check went unanswered", async () => {
    const { tracker, machine, sent, clock } = harness(
      machineUpdate({ channel: null, candidate_version: null }),
    );
    machine.checked = refusal(MACHINE_NOT_REACHED);

    await read(tracker, "stable");
    clock.now += MACHINE_CHECK_ON_OPEN_AFTER_MS + 1000;
    await read(tracker, "stable");

    expect(sent.filter((line) => line.startsWith("check"))).toEqual([
      "check stable",
      "check stable",
    ]);
  });

  it("asks at once for another channel the workspace was moved to meanwhile", async () => {
    const { tracker, sent } = harness(machineUpdate({ channel: "stable" }));

    await read(tracker, "beta");
    await read(tracker, "alpha");

    expect(sent.filter((line) => line.startsWith("check"))).toEqual([
      "check beta",
      "check alpha",
    ]);
  });

  it.each(["DOWNLOADING", "CHECKING", "STALLED", "REBOOTING"])(
    "asks nothing of a machine that says it is %s",
    async (activity) => {
      const { tracker, sent } = harness(
        machineUpdate({
          channel: "stable",
          activity,
          last_run: machineUpdateRun({ outcome: null }),
        }),
      );

      await read(tracker, "beta");

      expect(sent.filter((line) => line.startsWith("check"))).toEqual([]);
    },
  );

  it("names the machine's own channel for a workspace that names none this build knows", async () => {
    const { tracker, sent } = harness(
      machineUpdate({ channel: "beta", checked_at: null }),
    );

    await read(tracker, "nightly");

    expect(sent).toEqual(["status", "read", "check beta"]);
  });

  it("asks nothing when neither the workspace nor the machine names a channel", async () => {
    const { tracker, sent } = harness(
      machineUpdate({ channel: null, checked_at: null }),
    );

    await read(tracker, null);

    expect(sent).toEqual(["status", "read"]);
    expect(refusalCodeOf(await tracker.check(AGENT))).toBe(
      NO_RELEASE_CHANNEL_CODE,
    );
    expect(refusalCodeOf(await tracker.start(AGENT, "0.3.0"))).toBe(
      NO_RELEASE_CHANNEL_CODE,
    );
    expect(sent).toEqual(["status", "read"]);
  });

  it("keeps the channel a workspace last named, through a read that names none", async () => {
    const { tracker, sent } = harness(machineUpdate({ channel: "stable" }));
    await read(tracker, "stable");

    // The workspace did not answer this time, so its channel was not read.
    await tracker.read(AGENT);
    const result = await tracker.check(AGENT);

    expect(result.ok).toBe(true);
    expect(sent).toEqual(["status", "read", "read", "check stable"]);
  });
});

describe("a check the owner asks for", () => {
  it("is sent whatever the machine last said of its check, and answers what the machine then holds", async () => {
    const { tracker, machine, sent, changes } = harness();
    await read(tracker, "stable");
    machine.checked = {
      ok: true,
      status: 200,
      body: {
        update: machineUpdate({
          candidate_version: "0.3.0",
          is_update_available: true,
        }),
      },
    };
    const before = changes.count;

    const result = await tracker.check(AGENT);

    expect(result.ok).toBe(true);
    expect(sent).toEqual(["status", "read", "check stable"]);
    expect(tracker.rowOf(AGENT)).toMatchObject({
      is_update_available: true,
      candidate_version: "0.3.0",
    });
    // Once for the check going out, and once for its answer.
    expect(changes.count).toBe(before + 2);
  });

  it("answers the failure of a check that did not reach the machine, and leaves the row as it was", async () => {
    const { tracker, machine } = harness();
    await read(tracker, "stable");
    machine.checked = refusal(MACHINE_NOT_REACHED);

    const result = await tracker.check(AGENT);

    expect(refusalCodeOf(result)).toBe(MACHINE_NOT_REACHED);
    expect(tracker.rowOf(AGENT)).toMatchObject({
      is_check_pending: false,
      reach: "REACHED",
    });
  });

  it("is refused, and not sent, for a machine that was never read", async () => {
    const { tracker, sent } = harness();

    const result = await tracker.check(AGENT);

    expect(refusalCodeOf(result)).toBe(MACHINE_UPDATE_NOT_OFFERED_CODE);
    expect(sent).toEqual([]);
  });
});

describe("the update a window starts", () => {
  const OFFERED = machineUpdate({
    candidate_version: "0.3.0",
    is_update_available: true,
  });

  it("names the version it is given on the workspace's channel, and shows the start until it is answered", async () => {
    const { tracker, machine, sent } = harness(OFFERED);
    await read(tracker, "beta");
    sent.length = 0;
    machine.started = {
      ok: true,
      status: 200,
      body: { update: installing("DOWNLOADING") },
    };

    const starting = tracker.start(AGENT, "0.3.0");
    expect(tracker.rowOf(AGENT)).toMatchObject({
      pending_start_version: "0.3.0",
      activity: "IDLE",
    });
    const result = await starting;

    expect(result.ok).toBe(true);
    expect(sent).toEqual(["start beta 0.3.0"]);
    expect(tracker.rowOf(AGENT)).toMatchObject({
      pending_start_version: null,
      activity: "DOWNLOADING",
      last_run: { target_version: "0.3.0", outcome: null },
    });
  });

  it("drops the answer of a read that was sent before the start and comes after its answer", async () => {
    const { tracker, machine, scheduled, sent } = harness(OFFERED);
    await read(tracker, "stable");
    sent.length = 0;
    const readBeforeTheStart = held<MachineUpdate>();
    machine.read = readBeforeTheStart.answer;
    const reading = tracker.read(AGENT);
    await settle();
    machine.started = {
      ok: true,
      status: 200,
      body: { update: installing("DOWNLOADING") },
    };

    await tracker.start(AGENT, "0.3.0");
    readBeforeTheStart.give({ ok: true, status: 200, body: OFFERED });
    await reading;
    await settle();

    expect(sent).toEqual(["read", "start stable 0.3.0"]);
    expect(tracker.rowOf(AGENT)).toMatchObject({
      activity: "DOWNLOADING",
      last_run: { target_version: "0.3.0", outcome: null },
      reach: "REACHED",
    });
    // The run goes on being followed.
    expect(scheduled.map((entry) => entry.milliseconds)).toEqual([
      MACHINE_RUN_POLL_INTERVAL_MS,
    ]);
  });

  it("answers the machine's refusal, and reads the machine for the run that is in its way", async () => {
    const { tracker, machine, holds, sent } = harness(OFFERED);
    await read(tracker, "stable");
    sent.length = 0;
    machine.started = refusal("UPDATE_IN_PROGRESS", 409);
    holds(installing());

    const result = await tracker.start(AGENT, "0.4.0");
    await settle();

    expect(refusalCodeOf(result)).toBe("UPDATE_IN_PROGRESS");
    expect(sent).toEqual(["start stable 0.4.0", "read"]);
    expect(tracker.rowOf(AGENT)).toMatchObject({
      pending_start_version: null,
      activity: "INSTALLING",
    });
  });

  it("reads the machine anew after a start whose answer was lost, once a read sent before it has ended", async () => {
    const { tracker, machine, holds, sent } = harness(OFFERED);
    await read(tracker, "stable");
    sent.length = 0;
    const readBeforeTheStart = held<MachineUpdate>();
    machine.read = readBeforeTheStart.answer;
    const reading = tracker.read(AGENT);
    await settle();
    machine.started = refusal(MACHINE_NOT_REACHED);

    const starting = tracker.start(AGENT, "0.3.0");
    await settle();
    // The machine took the start all the same.
    machine.read = null;
    holds(installing("DOWNLOADING"));
    readBeforeTheStart.give({ ok: true, status: 200, body: OFFERED });
    await reading;
    const result = await starting;

    expect(sent).toEqual(["read", "start stable 0.3.0", "read"]);
    expect(tracker.rowOf(AGENT)).toMatchObject({
      activity: "DOWNLOADING",
      last_run: { target_version: "0.3.0", outcome: null },
    });
    // The run the press asked for is under way, so the press did not fail.
    expect(result.ok).toBe(true);
  });

  it("answers a start whose answer was lost as taken when the machine then runs that version, and as failed when it runs no update", async () => {
    const taken = harness(OFFERED);
    const untaken = harness(OFFERED);
    for (const { tracker, machine } of [taken, untaken]) {
      await read(tracker, "stable");
      machine.started = refusal(MACHINE_NOT_REACHED);
    }
    taken.holds(UPDATED);

    const takenResult = await taken.tracker.start(AGENT, "0.3.0");
    const untakenResult = await untaken.tracker.start(AGENT, "0.3.0");

    expect(takenResult.ok).toBe(true);
    expect(refusalCodeOf(untakenResult)).toBe(MACHINE_NOT_REACHED);
  });

  it("reads a machine as not reached at once when a read and then the start itself go unanswered, whichever fails first", async () => {
    const { tracker, machine, unreachable, scheduled } = harness(OFFERED);
    await read(tracker, "stable");
    const start = held<MachineUpdateAnswer>();
    machine.started = start.answer;
    const starting = tracker.start(AGENT, "0.3.0");
    await settle();
    // A read fails while the start is out, and then the start does.
    unreachable();
    await read(tracker);
    start.give(refusal(MACHINE_NOT_REACHED));
    await starting;
    await settle();

    // No run is known to have begun, so these are no reads an update left unanswered.
    expect(tracker.rowOf(AGENT)).toMatchObject({ reach: "NOT_REACHED", activity: "IDLE" });
    expect(scheduled).toEqual([]);
  });

  it("is refused, and not sent, for a machine whose doorway does not name the update", async () => {
    const { tracker, machine, sent } = harness();
    machine.status = {
      ok: true,
      status: 200,
      body: statusNaming(["snapshot"]),
    };
    await read(tracker, "stable");

    const result = await tracker.start(AGENT, "0.3.0");

    expect(refusalCodeOf(result)).toBe(MACHINE_UPDATE_NOT_OFFERED_CODE);
    expect(sent).toEqual(["status"]);
  });
});

describe("a run that is under way", () => {
  it("is read every five seconds, until the machine says it has ended", async () => {
    const { tracker, holds, sent, scheduled, pass } = harness(
      installing("DOWNLOADING"),
    );
    await read(tracker, "stable");
    expect(scheduled.map((entry) => entry.milliseconds)).toEqual([
      MACHINE_RUN_POLL_INTERVAL_MS,
    ]);
    sent.length = 0;

    await pass(MACHINE_RUN_POLL_INTERVAL_MS);
    holds(installing("INSTALLING"));
    await pass(MACHINE_RUN_POLL_INTERVAL_MS);
    holds(installing("VERIFYING"));
    await pass(MACHINE_RUN_POLL_INTERVAL_MS);

    expect(sent).toEqual(["read", "read", "read"]);
    expect(tracker.rowOf(AGENT)?.activity).toBe("VERIFYING");
    expect(scheduled).toHaveLength(1);

    holds(UPDATED);
    await pass(MACHINE_RUN_POLL_INTERVAL_MS);

    expect(tracker.rowOf(AGENT)).toMatchObject({
      installed_version: "0.3.0",
      activity: "IDLE",
    });
    expect(scheduled).toEqual([]);
  });

  it("has the kept status forgotten and read again when it ends, for the operations the new doorway names", async () => {
    const { tracker, machine, holds, sent, pass } = harness(installing());
    await read(tracker, "stable");
    sent.length = 0;
    machine.status = {
      ok: true,
      status: 200,
      body: statusNaming([...UPDATE_OPERATIONS, "machine.restart"], {
        package_version: "0.3.0",
      }),
    };

    holds(UPDATED);
    await pass(MACHINE_RUN_POLL_INTERVAL_MS);

    expect(sent).toEqual(["read", "forget", "status"]);
    // The status is forgotten once, and not with each read after the run.
    await read(tracker, "stable");
    expect(sent).toEqual(["read", "forget", "status", "read"]);
  });

  it("has the kept status forgotten when it ends by going back, too", async () => {
    const { tracker, holds, sent, pass } = harness(installing("ROLLING_BACK"));
    await read(tracker, "stable");
    sent.length = 0;

    holds(
      machineUpdate({
        candidate_version: "0.3.0",
        is_update_available: true,
        last_run: machineUpdateRun({
          outcome: "ROLLED_BACK",
          reason: "NOT_SERVING_AFTER_INSTALL",
        }),
      }),
    );
    await pass(MACHINE_RUN_POLL_INTERVAL_MS);

    expect(sent).toEqual(["read", "forget", "status"]);
  });

  it("begins to be read when a start is answered, and no sooner", async () => {
    const { tracker, machine, scheduled } = harness(
      machineUpdate({ candidate_version: "0.3.0", is_update_available: true }),
    );
    await read(tracker, "stable");
    expect(scheduled).toEqual([]);
    machine.started = {
      ok: true,
      status: 200,
      body: { update: installing("DOWNLOADING") },
    };

    await tracker.start(AGENT, "0.3.0");

    expect(scheduled.map((entry) => entry.milliseconds)).toEqual([
      MACHINE_RUN_POLL_INTERVAL_MS,
    ]);
  });

  it("is not read while the page is hidden, and is read again once it shows", async () => {
    const { tracker, sent, clock, pass } = harness(installing());
    await read(tracker, "stable");
    sent.length = 0;

    clock.isVisible = false;
    await pass(MACHINE_RUN_POLL_INTERVAL_MS);
    await pass(MACHINE_RUN_POLL_INTERVAL_MS);
    expect(sent).toEqual([]);

    clock.isVisible = true;
    await pass(MACHINE_RUN_POLL_INTERVAL_MS);
    expect(sent).toEqual(["read"]);
  });

  it("is not followed while nobody listens, and is once someone does", async () => {
    const { tracker, scheduled, clock } = harness(installing());
    clock.isListening = false;
    await read(tracker, "stable");
    expect(scheduled).toEqual([]);

    clock.isListening = true;
    tracker.keepPolling();
    expect(scheduled).toHaveLength(1);

    clock.isListening = false;
    tracker.keepPolling();
    expect(scheduled).toEqual([]);
  });

  it("is followed for each machine that runs one, and for no other", async () => {
    const { tracker, machineOf, sent, pass } = harness(installing());
    machineOf(OTHER).update = { ok: true, status: 200, body: machineUpdate() };
    await read(tracker, "stable");
    await read(tracker, "stable", OTHER);
    sent.length = 0;

    await pass(MACHINE_RUN_POLL_INTERVAL_MS);

    // One read, of the machine that is updating.
    expect(sent).toEqual(["read"]);
  });

  it("stops being followed for a machine the tracker is told to forget", async () => {
    const { tracker, scheduled } = harness(installing());
    await read(tracker, "stable");

    tracker.forget(AGENT);

    expect(scheduled).toEqual([]);
  });

  it("follows a check the machine says is still running, too", async () => {
    const { tracker, holds, sent, scheduled, pass } = harness(
      machineUpdate({ activity: "CHECKING" }),
    );
    await read(tracker, "stable");
    sent.length = 0;

    holds(machineUpdate());
    await pass(MACHINE_RUN_POLL_INTERVAL_MS);

    expect(sent).toEqual(["read"]);
    expect(scheduled).toEqual([]);
  });
});

describe("a run during which the machine cannot be read", () => {
  it("goes on reading as under way for less than three minutes of such reads", async () => {
    const { tracker, unreachable, sent, scheduled, pass } =
      harness(installing());
    await read(tracker, "stable");
    sent.length = 0;

    unreachable();
    await pass(MACHINE_RUN_POLL_INTERVAL_MS);
    expect(tracker.rowOf(AGENT)).toMatchObject({
      activity: "INSTALLING",
      reach: "REACHED",
    });
    // Two minutes and fifty-five seconds after the first read that went unanswered.
    for (
      let elapsed = 0;
      elapsed < MACHINE_RESTART_GRACE_MS - MACHINE_RUN_POLL_INTERVAL_MS;
      elapsed += MACHINE_RUN_POLL_INTERVAL_MS
    )
      await pass(MACHINE_RUN_POLL_INTERVAL_MS);

    expect(tracker.rowOf(AGENT)).toMatchObject({
      activity: "INSTALLING",
      reach: "REACHED",
    });
    // It is still asked every five seconds: the doorway comes back by itself.
    expect(sent).toHaveLength(
      MACHINE_RESTART_GRACE_MS / MACHINE_RUN_POLL_INTERVAL_MS,
    );
    expect(scheduled).toHaveLength(1);
  });

  it("shows the run again as soon as the machine answers within those three minutes", async () => {
    const { tracker, unreachable, holds, pass, changes } =
      harness(installing());
    await read(tracker, "stable");
    unreachable();
    await pass(MACHINE_RUN_POLL_INTERVAL_MS);
    await pass(MACHINE_RUN_POLL_INTERVAL_MS);
    const before = changes.count;

    holds(installing("VERIFYING"));
    await pass(MACHINE_RUN_POLL_INTERVAL_MS);

    expect(tracker.rowOf(AGENT)).toMatchObject({
      activity: "VERIFYING",
      reach: "REACHED",
    });
    expect(changes.count).toBe(before + 1);
  });

  it("says the machine cannot be reached after three minutes of them, and stops asking every five seconds", async () => {
    const { tracker, unreachable, sent, scheduled, pass, changes } =
      harness(installing());
    await read(tracker, "stable");
    unreachable();
    await pass(MACHINE_RUN_POLL_INTERVAL_MS);
    for (
      let elapsed = 0;
      elapsed < MACHINE_RESTART_GRACE_MS - MACHINE_RUN_POLL_INTERVAL_MS;
      elapsed += MACHINE_RUN_POLL_INTERVAL_MS
    )
      await pass(MACHINE_RUN_POLL_INTERVAL_MS);
    expect(tracker.rowOf(AGENT)?.reach).toBe("REACHED");
    const before = changes.count;
    sent.length = 0;

    // The read three minutes after the first that went unanswered.
    await pass(MACHINE_RUN_POLL_INTERVAL_MS);

    expect(sent).toEqual(["read"]);
    expect(tracker.rowOf(AGENT)).toMatchObject({
      activity: "INSTALLING",
      reach: "LOST_DURING_RUN",
    });
    expect(changes.count).toBe(before + 1);
    expect(scheduled).toEqual([]);
  });

  it("is over once a later read of the workspace finds the machine answering, with the status read anew", async () => {
    const { tracker, unreachable, holds, sent, scheduled, pass } =
      harness(installing());
    await read(tracker, "stable");
    unreachable();
    for (
      let elapsed = 0;
      elapsed <= MACHINE_RESTART_GRACE_MS;
      elapsed += MACHINE_RUN_POLL_INTERVAL_MS
    )
      await pass(MACHINE_RUN_POLL_INTERVAL_MS);
    expect(tracker.rowOf(AGENT)?.reach).toBe("LOST_DURING_RUN");
    sent.length = 0;

    holds(UPDATED);
    await read(tracker, "stable");

    expect(tracker.rowOf(AGENT)).toMatchObject({
      installed_version: "0.3.0",
      activity: "IDLE",
      reach: "REACHED",
    });
    expect(sent).toEqual(["read", "forget", "status"]);
    expect(scheduled).toEqual([]);
  });

  it("is followed again when the machine comes back still updating", async () => {
    const { tracker, unreachable, holds, scheduled, pass } =
      harness(installing());
    await read(tracker, "stable");
    unreachable();
    for (
      let elapsed = 0;
      elapsed <= MACHINE_RESTART_GRACE_MS;
      elapsed += MACHINE_RUN_POLL_INTERVAL_MS
    )
      await pass(MACHINE_RUN_POLL_INTERVAL_MS);
    expect(scheduled).toEqual([]);

    holds(installing("ROLLING_BACK"));
    await read(tracker, "stable");

    expect(tracker.rowOf(AGENT)).toMatchObject({
      activity: "ROLLING_BACK",
      reach: "REACHED",
    });
    expect(scheduled).toHaveLength(1);
  });
});

describe("a machine whose kept status names another version than the machine runs", () => {
  it("has that status forgotten and read again: another client updated the machine", async () => {
    const { tracker, machine, holds, sent } = harness();
    await read(tracker, "stable");
    sent.length = 0;
    machine.status = {
      ok: true,
      status: 200,
      body: statusNaming(UPDATE_OPERATIONS, { package_version: "0.3.0" }),
    };

    holds(UPDATED);
    await read(tracker, "stable");
    await read(tracker, "stable");

    expect(sent).toEqual(["read", "forget", "status", "read"]);
  });

  it("reads a status that goes on naming another version again once, and not with every read", async () => {
    const { tracker, holds, sent } = harness();
    await read(tracker, "stable");
    sent.length = 0;

    // The status the machine answers still names 0.2.0.
    holds(UPDATED);
    await read(tracker, "stable");
    await read(tracker, "stable");
    await read(tracker, "stable");

    expect(sent).toEqual(["read", "forget", "status", "read", "read"]);
  });
});

describe("the notice of how a machine's last update ended", () => {
  it("is put away in this window, for that run alone", async () => {
    const { tracker, holds, changes } = harness(UPDATED);
    await read(tracker, "stable");
    expect(tracker.rowOf(AGENT)?.is_run_notice_dismissed).toBe(false);
    const before = changes.count;

    tracker.dismissNotice(AGENT);

    expect(tracker.rowOf(AGENT)?.is_run_notice_dismissed).toBe(true);
    expect(changes.count).toBe(before + 1);

    // A later run's notice is another notice.
    holds(
      machineUpdate({
        installed_version: "0.4.0",
        candidate_version: "0.4.0",
        last_run: machineUpdateRun({
          target_version: "0.4.0",
          from_version: "0.3.0",
          started_at: "2026-12-05T08:00:00Z",
        }),
      }),
    );
    await read(tracker, "stable");
    expect(tracker.rowOf(AGENT)?.is_run_notice_dismissed).toBe(false);
  });

  it("is nothing to put away for a machine that never ran an update", async () => {
    const { tracker, changes } = harness();
    await read(tracker, "stable");
    const before = changes.count;

    tracker.dismissNotice(AGENT);
    tracker.dismissNotice(OTHER);

    expect(changes.count).toBe(before);
  });
});
