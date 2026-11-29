import { describe, expect, it } from "vitest";
import type { RequestResult } from "../result";
import { machineUpdate, machineUpdateRun } from "./fixtures.testing";
import type { OperationName } from "./operations";
import type { OperationSender, SendOptions } from "./sender";
import { createMachineUpdates } from "./update";

const AGENT = "agent-" + "d".repeat(32);

interface Sent {
  workspaceId: string;
  operation: OperationName;
  /** Undefined for a read, which carries none. */
  body?: unknown;
  options?: SendOptions;
}

/** The update group over a sender that records what it is handed and answers `answer`. */
function harness(answer: RequestResult) {
  const sent: Sent[] = [];
  const sender: OperationSender = {
    read: async (workspaceId, operation) => {
      sent.push({ workspaceId, operation });
      return answer;
    },
    send: async (workspaceId, operation, body, options) => {
      sent.push({ workspaceId, operation, body, options });
      return answer;
    },
  };
  return { update: createMachineUpdates(sender), sent };
}

function answered(body: unknown): RequestResult {
  return { ok: true, status: 200, body: body as RequestResult["body"] };
}

const IN_PROGRESS: RequestResult = {
  ok: false,
  status: 409,
  body: {
    code: "UPDATE_IN_PROGRESS",
    error: "Another version is being installed.",
    detail: null,
  },
  answeredBy: "upstream",
};

describe("the update of a machine's own software", () => {
  it("reads what the machine holds of its update", async () => {
    const held = machineUpdate({ last_run: machineUpdateRun() });
    const { update, sent } = harness(answered(held));

    const result = await update.read(AGENT);

    expect(result).toEqual({ ok: true, status: 200, body: held });
    expect(sent).toEqual([{ workspaceId: AGENT, operation: "update" }]);
  });

  it("asks for a check of one channel, and answers what the machine then holds", async () => {
    const held = machineUpdate({
      channel: "beta",
      candidate_version: "0.3.0",
      is_update_available: true,
    });
    const { update, sent } = harness(answered({ update: held }));

    const result = await update.check(AGENT, "beta");

    expect(result).toEqual({ ok: true, status: 200, body: { update: held } });
    expect(sent).toEqual([
      {
        workspaceId: AGENT,
        operation: "update.check",
        body: { channel: "beta" },
        options: undefined,
      },
    ]);
  });

  it("starts the update to the version it is given, on the channel it is given", async () => {
    const held = machineUpdate({
      activity: "DOWNLOADING",
      last_run: machineUpdateRun({ outcome: null }),
    });
    const { update, sent } = harness(answered({ update: held }));

    const result = await update.start(AGENT, "stable", "0.3.0");

    expect(result).toEqual({ ok: true, status: 200, body: { update: held } });
    expect(sent).toEqual([
      {
        workspaceId: AGENT,
        operation: "update.start",
        body: { channel: "stable", version: "0.3.0" },
        options: undefined,
      },
    ]);
  });

  it("answers the machine's refusal as it came", async () => {
    const { update } = harness(IN_PROGRESS);

    expect(await update.start(AGENT, "stable", "0.4.0")).toEqual(IN_PROGRESS);
    expect(await update.check(AGENT, "stable")).toEqual(IN_PROGRESS);
    expect(await update.read(AGENT)).toEqual(IN_PROGRESS);
  });

  it.each([
    [
      "read",
      (update: ReturnType<typeof createMachineUpdates>) => update.read(AGENT),
      { update: machineUpdate() },
    ],
    [
      "check",
      (update: ReturnType<typeof createMachineUpdates>) =>
        update.check(AGENT, "stable"),
      machineUpdate(),
    ],
    [
      "start",
      (update: ReturnType<typeof createMachineUpdates>) =>
        update.start(AGENT, "stable", "0.3.0"),
      { update: { ...machineUpdate(), activity: 7 } },
    ],
  ])(
    "answers a failure for an answer of %s that is not of its shape",
    async (_name, ask, body) => {
      const { update } = harness(answered(body));

      const result = await ask(update);

      expect(result).toMatchObject({
        ok: false,
        status: 502,
        answeredBy: "upstream",
      });
    },
  );
});
