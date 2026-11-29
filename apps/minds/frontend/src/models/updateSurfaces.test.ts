import { describe, expect, it } from "vitest";
import type { UiWorkspaceUpdate } from "../platform/feed/messages";
import { machineUpdateRun } from "../platform/machine/fixtures.testing";
import { machineUpdateRow as machineRow } from "../platform/workspace/machineUpdate.testing";
import type { MachineUpdateRow } from "../platform/workspace/machineUpdateRow";
import { OUT_OF_DATE_UPDATE } from "../testing";
import { NEWER_WORKSPACE_SENTENCE } from "../platform/workspace/routes";
import { OLDEST_IN_PLACE_UPDATABLE_VERSION } from "../platform/workspace/updateRow";
import {
  MACHINE_UPDATE_INTERRUPTION_NOTE,
  isSpecificVersionOffered,
  kernelCardFor,
  machineCardFor,
  updateNavDotFor,
  updatePillFor,
  updateTabActionsFor,
  updateTabStatusFor,
} from "./updateSurfaces";
import { displayVersion, updateBadgeFor } from "./updates";

const BEHIND: UiWorkspaceUpdate = {
  ...OUT_OF_DATE_UPDATE,
  is_workspace_readable: true,
};
const SECURITY: UiWorkspaceUpdate = {
  ...BEHIND,
  availability: "SECURITY_UPDATE",
  current_version: "minds-v0.4.0",
};
const CURRENT: UiWorkspaceUpdate = {
  ...BEHIND,
  availability: "UP_TO_DATE",
  current_version: "minds-v0.4.1",
};
const CHAT = "agent-update-chat";

/** Each state the mockup draws, as the pushed update state reads in it. */
const STATES: Record<
  string,
  { update: UiWorkspaceUpdate; isUpdating?: boolean }
> = {
  "up to date": { update: CURRENT },
  "out of date": { update: BEHIND },
  scheduled: { update: { ...BEHIND, is_scheduled: true } },
  "scheduled, last window missed": {
    update: {
      ...BEHIND,
      is_scheduled: true,
      last_skip_reason:
        "The last update window closed before the update could start.",
    },
  },
  starting: { update: { ...BEHIND, activity: "STARTING" }, isUpdating: true },
  "a press with no frame yet": { update: BEHIND, isUpdating: true },
  preparing: {
    update: { ...BEHIND, activity: "RUNNING", chat_agent_id: CHAT },
    isUpdating: true,
  },
  applying: {
    update: { ...BEHIND, activity: "APPLYING", chat_agent_id: CHAT },
    isUpdating: true,
  },
  finishing: {
    update: { ...CURRENT, activity: "FINISHING", chat_agent_id: CHAT },
    isUpdating: true,
  },
  waiting: {
    update: { ...BEHIND, activity: "WAITING", chat_agent_id: CHAT },
    isUpdating: true,
  },
  "waiting for a go-ahead": {
    update: {
      ...BEHIND,
      activity: "WAITING",
      is_hold_recorded: true,
      hold_detail: "v0.4.1 restarts every running chat.",
      chat_agent_id: CHAT,
    },
    isUpdating: true,
  },
  "didn't start": {
    update: {
      ...BEHIND,
      dispatch_failure: "Couldn't start the update agent in this workspace.",
    },
  },
  "needs a decision": {
    update: {
      ...BEHIND,
      verdict: "NEEDS_DECISION",
      is_decision_pending: true,
      verdict_detail: "It can't keep your Recipes app.",
      chat_agent_id: CHAT,
    },
  },
  failed: { update: { ...BEHIND, verdict: "STUCK", chat_agent_id: CHAT } },
  stalled: { update: { ...BEHIND, activity: "STALLED", chat_agent_id: CHAT } },
  "updated, with a note": {
    update: {
      ...CURRENT,
      verdict: "UPDATED_WITH_REBUILD_ITEMS",
      verdict_detail: "Rebuild your digest app.",
      success_note_version: "minds-v0.4.1",
      chat_agent_id: CHAT,
    },
  },
  updated: {
    update: {
      ...CURRENT,
      verdict: "UPDATED",
      success_note_version: "minds-v0.4.1",
      chat_agent_id: CHAT,
    },
  },
  "too old": {
    update: {
      ...BEHIND,
      availability: "NEEDS_RECREATION",
      current_version: "minds-v0.3.4",
    },
  },
  "ahead of Studio": {
    update: {
      ...BEHIND,
      availability: "APP_BEHIND",
      current_version: "minds-v0.4.2",
    },
  },
  "version unknown": {
    update: { ...BEHIND, availability: "UNKNOWN", current_version: "" },
  },
  "needs sign-in": { update: { ...BEHIND, needs_sign_in: true } },
  skipped: { update: { ...BEHIND, is_update_skipped: true } },
  "security update": { update: SECURITY },
  "security update, scheduled": { update: { ...SECURITY, is_scheduled: true } },
};

type PillRow = [
  label: string | null,
  tone?: "attention" | "quiet",
  target?: "chat" | "tab",
];

describe("the titlebar pill, for every update state", () => {
  const expected: Record<string, PillRow> = {
    "up to date": [null],
    "out of date": ["Update available", "quiet", "tab"],
    scheduled: [null],
    "scheduled, last window missed": [null],
    starting: ["Updating…", "quiet", "tab"],
    "a press with no frame yet": ["Updating…", "quiet", "tab"],
    preparing: ["Updating…", "quiet", "chat"],
    applying: [null],
    finishing: ["Finishing update…", "quiet", "chat"],
    waiting: ["Update needs a decision", "attention", "chat"],
    "waiting for a go-ahead": ["Update needs a decision", "attention", "chat"],
    "didn't start": ["Update didn't start", "attention", "tab"],
    "needs a decision": ["Update needs a decision", "attention", "chat"],
    failed: ["Update didn't finish", "attention", "chat"],
    stalled: ["Update didn't finish", "attention", "chat"],
    "updated, with a note": ["Updated, with a note", "quiet", "chat"],
    updated: [null],
    "too old": ["Workspace too old to update", "attention", "tab"],
    "ahead of Studio": [null],
    "version unknown": [null],
    "needs sign-in": ["Update needs sign-in", "attention", "tab"],
    skipped: [null],
    "security update": ["Security update available", "attention", "tab"],
    "security update, scheduled": [null],
  };

  it.each(Object.keys(STATES))("%s", (state) => {
    const { update, isUpdating = false } = STATES[state];
    const pill = updatePillFor(
      update,
      isUpdating,
      false,
      (update.chat_agent_id ?? "") !== "",
    );
    const [label, tone, target] = expected[state];
    if (label === null) {
      expect(pill).toBeNull();
      expect(updateNavDotFor(pill)).toBeNull();
      return;
    }
    expect(pill).toMatchObject({ label, tone, target });
    // The Updates tab's nav entry wears the pill's colour.
    expect(updateNavDotFor(pill)).toBe(
      pill?.tone === "attention" ? "warning" : pill?.dot,
    );
  });

  it("breathes only while a run is in flight, and is green only for a landed update's note", () => {
    const pulsing = Object.keys(STATES).filter(
      (state) =>
        updatePillFor(
          STATES[state].update,
          STATES[state].isUpdating ?? false,
          false,
          true,
        )?.isDotPulsing,
    );
    expect(pulsing).toEqual([
      "starting",
      "a press with no frame yet",
      "preparing",
      "finishing",
    ]);
    expect(
      updatePillFor(STATES["updated, with a note"].update, false, false, true)
        ?.dot,
    ).toBe("success");
  });

  it("opens the Updates tab instead of a chat it does not know yet", () => {
    for (const state of [
      "preparing",
      "finishing",
      "waiting",
      "needs a decision",
      "failed",
      "updated, with a note",
    ]) {
      expect(
        updatePillFor(
          STATES[state].update,
          STATES[state].isUpdating ?? false,
          false,
          false,
        )?.target,
      ).toBe("tab");
    }
  });

  it("says nothing of an offer auto-update will take care of, or of a scheduled security fix", () => {
    expect(updatePillFor(BEHIND, false, true, false)).toBeNull();
    expect(updatePillFor(SECURITY, false, true, false)).toBeNull();
    expect(
      updatePillFor(
        { ...SECURITY, is_scheduled: true, is_schedule_auto_armed: true },
        false,
        true,
        false,
      ),
    ).toBeNull();
    // One auto-update cannot arm still says it is behind.
    expect(
      updatePillFor(
        { ...BEHIND, is_workspace_readable: false },
        false,
        true,
        false,
      )?.label,
    ).toBe("Update available");
  });

  it("keeps the band's sentence as its hover text, and the hold's own line for a go-ahead", () => {
    expect(updatePillFor(BEHIND, false, false, false)?.tooltip).toBe(
      "This workspace is running an older version of Imbue Studio.",
    );
    expect(updatePillFor(SECURITY, false, false, false)?.tooltip).toBe(
      "An update for this workspace is available, which includes a critical security fix.",
    );
    expect(
      updatePillFor(STATES["waiting for a go-ahead"].update, true, false, true)
        ?.tooltip,
    ).toBe(
      "v0.4.1 restarts every running chat. This workspace's update is waiting for your go-ahead in its chat.",
    );
    expect(
      updatePillFor(STATES["too old"].update, false, false, false)?.tooltip,
    ).toBe("This workspace is too old to update in place.");
  });

  it("ranks a run in flight over how the last one ended, and that over a standing condition", () => {
    const failedAndBehind = {
      ...BEHIND,
      verdict: "STUCK" as const,
      needs_sign_in: true,
    };
    expect(updatePillFor(failedAndBehind, false, false, false)?.label).toBe(
      "Update didn't finish",
    );
    expect(
      updatePillFor(
        { ...failedAndBehind, activity: "RUNNING" },
        true,
        false,
        true,
      )?.label,
    ).toBe("Updating…");
  });
});

describe("the Updates tab, for every update state", () => {
  const expected: Record<
    string,
    { title: string; actions: string[]; costs?: boolean }
  > = {
    "up to date": { title: "Up to date", actions: [] },
    "out of date": {
      title: "Update available",
      actions: ["Schedule update", "Update now"],
      costs: true,
    },
    scheduled: {
      title: "Update scheduled",
      actions: ["Update now instead", "Cancel schedule"],
      costs: true,
    },
    "scheduled, last window missed": {
      title: "Update scheduled",
      actions: ["Update now instead", "Cancel schedule"],
      costs: true,
    },
    starting: { title: "Starting the update", actions: [] },
    "a press with no frame yet": { title: "Starting the update", actions: [] },
    preparing: { title: "Preparing the update", actions: ["Open chat"] },
    applying: { title: "Updating", actions: ["Open chat"] },
    finishing: { title: "Finishing the update", actions: ["Open chat"] },
    waiting: { title: "Waiting on you", actions: ["Open chat"] },
    "waiting for a go-ahead": {
      title: "Waiting for your go-ahead",
      actions: ["Open chat"],
    },
    "didn't start": {
      title: "Update didn't start",
      actions: ["Try again"],
    },
    "needs a decision": {
      title: "Needs your decision",
      actions: ["Open chat", "Dismiss"],
    },
    failed: { title: "Update didn't finish", actions: ["Open chat"] },
    stalled: { title: "Update didn't finish", actions: ["Open chat"] },
    "updated, with a note": { title: "Updated to v0.4.1", actions: ["Open chat"] },
    updated: { title: "Updated to v0.4.1", actions: ["Open chat"] },
    "too old": {
      title: "Too old to update in place",
      actions: ["Create a new workspace"],
    },
    "ahead of Studio": { title: "Ahead of Imbue Studio", actions: [] },
    "version unknown": {
      title: "Version unknown",
      actions: ["Schedule update", "Update now"],
      costs: true,
    },
    "needs sign-in": {
      title: "Sign in to update",
      actions: ["Sign in"],
      costs: true,
    },
    skipped: {
      title: "Skipped v0.4.1",
      actions: ["Schedule update", "Update now"],
      costs: true,
    },
    "security update": {
      title: "Update available",
      actions: ["Update now", "Schedule update"],
      costs: true,
    },
    "security update, scheduled": {
      title: "Update scheduled",
      actions: ["Update now instead", "Cancel schedule"],
      costs: true,
    },
  };

  it.each(Object.keys(STATES))("%s", (state) => {
    const { update, isUpdating = false } = STATES[state];
    const status = updateTabStatusFor(
      update,
      isUpdating,
      false,
      false,
      "2:00 AM-5:00 AM",
    );
    const actions = updateTabActionsFor(
      update,
      status,
      false,
      update.chat_agent_id ?? "",
    );
    expect(status.title).toBe(expected[state].title);
    expect(status.line).not.toBe("");
    expect(actions.map((action) => action.label)).toEqual(
      expected[state].actions,
    );
    expect(status.isCostShown).toBe(expected[state].costs ?? false);
  });

  it("quotes the update agent's own words where it left any", () => {
    const quoteOf = (state: string): string =>
      updateTabStatusFor(STATES[state].update, false, false, false, "").quote;
    expect(quoteOf("needs a decision")).toBe("It can't keep your Recipes app.");
    expect(quoteOf("updated, with a note")).toBe("Rebuild your digest app.");
    expect(quoteOf("out of date")).toBe("");
  });

  it("cards the security fix only while that release is still on offer", () => {
    const isShown = (update: UiWorkspaceUpdate, isUpdating = false): boolean =>
      updateTabStatusFor(update, isUpdating, false, false, "").isSecurityShown;
    expect(isShown(SECURITY)).toBe(true);
    expect(isShown({ ...SECURITY, is_scheduled: true })).toBe(true);
    expect(isShown({ ...SECURITY, needs_sign_in: true })).toBe(true);
    expect(isShown({ ...SECURITY, activity: "RUNNING" }, true)).toBe(false);
    expect(isShown(BEHIND)).toBe(false);
  });

  it("offers a skip, not a cancel, for a schedule auto-update armed, and says nothing is needed", () => {
    const armed = {
      ...BEHIND,
      is_scheduled: true,
      is_schedule_auto_armed: true,
    };
    const status = updateTabStatusFor(
      armed,
      false,
      false,
      true,
      "1:00 AM-4:00 AM",
    );
    expect(status.line).toBe(
      "Studio will update this workspace in the next update window (1:00 AM-4:00 AM). No action is needed.",
    );
    expect(
      updateTabActionsFor(armed, status, true, "").map(
        (action) => action.label,
      ),
    ).toEqual(["Update now instead", "Skip v0.4.1"]);
    // The same schedule under a manual setting is the user's to cancel.
    const manual = updateTabStatusFor(
      armed,
      false,
      false,
      false,
      "1:00 AM-4:00 AM",
    );
    expect(
      updateTabActionsFor(armed, manual, false, "").map(
        (action) => action.label,
      ),
    ).toEqual(["Update now instead", "Cancel schedule"]);
  });

  it.each([
    {
      ceiling: "the app's version",
      isSelfArming: false,
      title: "Ahead of Imbue Studio",
      line:
        "This workspace (v0.4.2) is newer than this copy of Imbue Studio (v0.4.1). " +
        "Update the app to catch up — there's nothing to run here.",
    },
    {
      ceiling: "its own release channel's version",
      isSelfArming: true,
      title: "Ahead of its release channel",
      line:
        "This workspace (v0.4.2) is newer than the version its release channel is on (v0.4.1). " +
        "There's nothing to run here.",
    },
  ])(
    "says of a workspace ahead of $ceiling what it is ahead of, and offers nothing",
    ({ isSelfArming, title, line }) => {
      const ahead = STATES["ahead of Studio"].update;

      const status = updateTabStatusFor(ahead, false, false, false, "", isSelfArming);

      expect(status).toMatchObject({ title, line });
      expect(status.line.includes("Update the app")).toBe(!isSelfArming);
      expect(updateTabActionsFor(ahead, status, false, "")).toEqual([]);
    },
  );

  it("says a stopped workspace's update waits for it to start, with nothing to do and no versions", () => {
    const status = updateTabStatusFor(BEHIND, false, true, false, "");
    expect(status).toMatchObject({
      title: "Workspace stopped",
      line: "Start this workspace to see its updates.",
      versions: null,
    });
    expect(updateTabActionsFor(BEHIND, status, false, "")).toEqual([]);
  });
});

describe("the Updates tab, in the states the mockup does not draw", () => {
  const lineOf = (update: UiWorkspaceUpdate, isUpdating = false): string =>
    updateTabStatusFor(update, isUpdating, false, false, "2:00 AM-5:00 AM")
      .line;

  it("offers no Open chat once the update's chat is gone", () => {
    const failed = STATES.failed.update;
    const status = updateTabStatusFor(failed, false, false, false, "");
    expect(updateTabActionsFor(failed, status, false, "")).toEqual([]);
  });

  it("names the oldest version that updates in place to a workspace below it", () => {
    expect(lineOf(STATES["too old"].update)).toBe(
      `This workspace runs v0.3.4; the oldest that updates in place is ${displayVersion(OLDEST_IN_PLACE_UPDATABLE_VERSION)}. ` +
        "Create a new workspace and ask its agent to migrate your work across.",
    );
  });

  it("says a run that found nothing to do changed nothing, with nothing to do about it", () => {
    const already = {
      ...CURRENT,
      verdict: "ALREADY_CURRENT" as const,
      chat_agent_id: CHAT,
    };
    const status = updateTabStatusFor(already, false, false, false, "");
    expect(status.title).toBe("Already up to date");
    expect(status.line).toBe(
      "This workspace is already up to date on v0.4.1. Nothing was changed.",
    );
    expect(updateTabActionsFor(already, status, false, CHAT)).toEqual([]);
  });

  it("names the version a refused update can still apply in place", () => {
    expect(
      lineOf({
        ...BEHIND,
        verdict: "REFUSED",
        in_place_compatible_ref: "minds-v0.4.0",
        chat_agent_id: CHAT,
      }),
    ).toBe(
      "The update wasn't applied. v0.4.0 can still be applied to this workspace. Check in with the update agent in the update chat.",
    );
    expect(lineOf({ ...BEHIND, verdict: "REFUSED", chat_agent_id: CHAT })).toBe(
      "The update wasn't applied. Check in with the update agent in the update chat.",
    );
  });

  it("says an agent that found the update can't apply in place, with the check-in line", () => {
    expect(lineOf({ ...BEHIND, verdict: "NEEDS_RECREATION", chat_agent_id: CHAT })).toBe(
      "The update agent found that this update can't be applied to this workspace in place. Check in with the update agent in the update chat.",
    );
  });

  it("points at the run's chat only while the app knows it", () => {
    const chatless = (fields: Partial<UiWorkspaceUpdate>, isUpdating = false): string =>
      lineOf({ ...BEHIND, ...fields }, isUpdating);
    expect(chatless({ verdict: "STUCK" })).toBe("The update ran into a problem it couldn't recover from.");
    expect(chatless({ verdict: "REFUSED" })).toBe("The update wasn't applied.");
    expect(chatless({ verdict: "NEEDS_DECISION", is_decision_pending: true })).toBe(
      "The update stopped short of applying: it can't keep something you built in this workspace.",
    );
    expect(chatless({ availability: "UP_TO_DATE", verdict: "UPDATED_WITH_REBUILD_ITEMS" })).toBe(
      "The update agent left a note for you, but its chat can't be found.",
    );
    expect(chatless({ activity: "STALLED", chat_agent_name: "update-self-1330f8" })).toBe(
      "The update agent is no longer running and never reported a result.",
    );
    expect(chatless({ activity: "RUNNING" }, true)).toBe("Preparing the update.");
    expect(chatless({ activity: "WAITING" }, true)).toBe("The update agent is waiting for you.");
    // A chat it knows is still offered.
    expect(chatless({ verdict: "STUCK", chat_agent_id: CHAT })).toBe(
      "The update ran into a problem it couldn't recover from. Check in with the update agent in the update chat.",
    );
    // The pill's hover text likewise.
    expect(updatePillFor({ ...BEHIND, is_decision_pending: true }, false, false, false)?.tooltip).toBe(
      "This workspace's update needs your answer.",
    );
    // And the home badges'.
    const waiting = { ...BEHIND, activity: "WAITING" as const };
    expect(updateBadgeFor(waiting, true)?.tooltip).toBe(
      "The update agent has stopped and is waiting for you — open this workspace's updates to continue",
    );
    expect(updateBadgeFor({ ...waiting, chat_agent_id: CHAT }, true)?.tooltip).toBe(
      "The update agent has stopped and is waiting in its chat — open this workspace to continue",
    );
    const undecided = { ...BEHIND, verdict: "NEEDS_DECISION" as const, is_decision_pending: true };
    expect(updateBadgeFor(undecided, false)?.tooltip).toBe(
      "The update can't keep something you built in this workspace",
    );
    expect(updateBadgeFor({ ...undecided, chat_agent_id: CHAT }, false)?.tooltip).toBe(
      "The update can't keep something you built in this workspace — decide in its chat",
    );
  });

  it("says why a window was missed, under the schedule's line", () => {
    const missed = {
      ...BEHIND,
      is_scheduled: true,
      last_skip_reason: "An update was already running in this workspace.",
    };
    expect(
      updateTabStatusFor(missed, false, false, false, "2:00 AM-5:00 AM")
        .secondaryLine,
    ).toBe(
      "An update was already running in this workspace. Studio will try again in the next window.",
    );
  });

  it("names the version a schedule or a run is aimed at", () => {
    expect(
      lineOf({
        ...BEHIND,
        is_scheduled: true,
        override_ref: "upstream/some-branch",
      }),
    ).toBe(
      "Scheduled to update to upstream/some-branch in the next update window (2:00 AM-5:00 AM).",
    );
    expect(
      lineOf(
        { ...BEHIND, activity: "RUNNING", target_override: "minds-v0.4.2", chat_agent_id: CHAT },
        true,
      ),
    ).toBe(
      "Preparing the update to minds-v0.4.2. The update chat has the live progress.",
    );
    // A schedule for another version can still be moved to the app's own.
    const aimed = {
      ...BEHIND,
      is_scheduled: true,
      override_ref: "upstream/some-branch",
    };
    const status = updateTabStatusFor(aimed, false, false, false, "");
    expect(updateTabActionsFor(aimed, status, false, "")).toContainEqual(
      expect.objectContaining({
        label: "Schedule update",
        targetRef: "minds-v0.4.1",
      }),
    );
  });

  it("says a run's chat was deleted before it reported, rather than to check in with it", () => {
    expect(lineOf({ ...BEHIND, activity: "STALLED", is_chat_gone: true })).toBe(
      "The update's chat was deleted before the update recorded a result.",
    );
  });

  it("drops Try again for a workspace with nothing to run", () => {
    const refused = {
      ...CURRENT,
      dispatch_failure: "Couldn't start this workspace to run the update.",
    };
    const status = updateTabStatusFor(refused, false, false, false, "");
    expect(updateTabActionsFor(refused, status, false, "")).toEqual([]);
  });
});

describe("the Updates tab under auto-update, by how far behind the workspace is", () => {
  const PATCH: UiWorkspaceUpdate = { ...BEHIND, availability: "PATCH_AVAILABLE", current_version: "minds-v0.4.0" };
  const OFFERED = "v0.4.1 is ready for this workspace. Schedule it for the update window, or update now.";
  const HANDLED =
    "v0.4.1 is ready for this workspace. Studio will schedule it for the next window, or schedule or update it yourself.";
  const SKIPPED =
    "You skipped v0.4.1 for this workspace. Imbue Studio won't update it automatically until a newer version is available.";

  // Whether an update is armed with nobody asking is the workspace's own to say, whatever the gap.
  it.each<[string, UiWorkspaceUpdate, string, string, string]>([
    ["a release behind, arming itself", { ...BEHIND, will_self_arm: true }, "offered", "Update available", HANDLED],
    ["a release behind, which nothing arms", { ...BEHIND, will_self_arm: false }, "offered", "Update available", OFFERED],
    ["a patch behind, arming itself", { ...PATCH, will_self_arm: true }, "offered", "Update available", HANDLED],
    ["a patch behind, which nothing arms", { ...PATCH, will_self_arm: false }, "offered", "Update available", OFFERED],
    ["a release behind, skipped", { ...BEHIND, is_update_skipped: true }, "skipped", "Skipped v0.4.1", SKIPPED],
    ["a patch behind, skipped", { ...PATCH, is_update_skipped: true }, "skipped", "Skipped v0.4.1", SKIPPED],
    // A schedule armed by hand since is the newer intent.
    [
      "a patch behind, skipped, then scheduled by hand",
      { ...PATCH, is_update_skipped: true, is_scheduled: true },
      "scheduled",
      "Update scheduled",
      "Scheduled to update in the next update window (2:00 AM-5:00 AM).",
    ],
  ])("says of a workspace %s what will be done about it", (_case, update, situation, title, line) => {
    const status = updateTabStatusFor(update, false, false, true, "2:00 AM-5:00 AM");

    expect(status).toMatchObject({ situation, title, line });
  });

  it("keeps a skipped patch off the badge and the pill, which offer nothing for a patch", () => {
    const skipped = { ...PATCH, is_update_skipped: true };

    expect(updateBadgeFor(skipped, false, true)).toBeNull();
    expect(updatePillFor(skipped, false, true, false)).toBeNull();
  });
});

describe("a workspace on a template this build is too old for", () => {
  const tooNew: UiWorkspaceUpdate = {
    availability: "UNKNOWN",
    unknown_reason: "NEWER_WORKSPACE",
    current_version: "minds-v9.0.0",
    supported_version: "",
    activity: "IDLE",
  };

  it("says in the Updates tab that it needs a newer Imbue Studio, and offers nothing to press", () => {
    const status = updateTabStatusFor(tooNew, false, false, false, "");

    expect(status).toMatchObject({
      situation: "unknown",
      title: "Needs a newer Imbue Studio",
      line: NEWER_WORKSPACE_SENTENCE,
      isCostShown: false,
    });
    expect(updateTabActionsFor(tooNew, status, false, "")).toEqual([]);
    expect(isSpecificVersionOffered(tooNew, status)).toBe(false);
  });

  it.each([
    ["UPDATE_APP", "Update Imbue Studio, then try again."],
    ["RELOAD_PAGE", "Reload this page, then try again."],
  ] as const)("ends its line on how this platform's client gets current (%s)", (gettingCurrent, ending) => {
    const status = updateTabStatusFor(tooNew, false, false, false, "", false, gettingCurrent);

    expect(status.line).toBe(
      `This workspace is on a newer version than this copy of Imbue Studio can work with. ${ending}`,
    );
  });

  it("says so on its badge, which does not call its version unknown", () => {
    const badge = updateBadgeFor(tooNew, false);

    expect(badge?.label).toBe("Needs newer Studio");
    expect(badge?.tooltip).toContain("newer version than this copy of Imbue Studio");
  });

  it("says nothing of a kernel restart probed for earlier, which its tab does not offer", () => {
    const vulnerable: UiWorkspaceUpdate = { ...tooNew, kernel: { status: "VULNERABLE", is_fix_offered: true } };

    expect(updateBadgeFor(vulnerable, false)?.label).toBe("Needs newer Studio");
    expect(updatePillFor(vulnerable, false, false, false)).toBeNull();
  });
});

describe("the kernel security card", () => {
  const VULNERABLE: UiWorkspaceUpdate = {
    ...CURRENT,
    kernel: {
      status: "VULNERABLE",
      running_kernel: "6.12.96+deb13-cloud-arm64",
      fixed_version: "6.12.113-1",
      is_fix_offered: true,
      activity: "IDLE",
      failure: "",
      is_fix_landed: false,
    },
  };

  it("pills and cards a machine whose template is current but whose kernel is not", () => {
    expect(updatePillFor(VULNERABLE, false, false, false)).toMatchObject({
      state: "kernel-update",
      label: "Security update available",
      tone: "attention",
      target: "tab",
    });
    expect(kernelCardFor(VULNERABLE)).toMatchObject({ state: "offered", actionLabel: "Restart machine" });
    expect(kernelCardFor(VULNERABLE)?.line).toContain("6.12.96+deb13-cloud-arm64");
  });

  it("lets a template security update go first", () => {
    const both: UiWorkspaceUpdate = { ...VULNERABLE, availability: "SECURITY_UPDATE", current_version: "minds-v0.8.7" };
    expect(updatePillFor(both, false, false, false)?.state).toBe("security-update");
    expect(updateBadgeFor(both, false)?.state).toBe("security-update");
  });

  it("says nothing of a machine whose kernel is fixed, unread, or not the app's to restart", () => {
    const fixed: UiWorkspaceUpdate = {
      ...VULNERABLE,
      kernel: { ...VULNERABLE.kernel, status: "FIXED", is_fix_offered: false },
    };
    const unread: UiWorkspaceUpdate = { ...CURRENT, kernel: { status: "UNKNOWN" } };
    const vulnerableElsewhere: UiWorkspaceUpdate = {
      ...VULNERABLE,
      kernel: { ...VULNERABLE.kernel, is_fix_offered: false },
    };
    for (const update of [fixed, unread, vulnerableElsewhere, CURRENT]) {
      expect(updatePillFor(update, false, false, false)).toBeNull();
      expect(updateBadgeFor(update, false)).toBeNull();
      expect(kernelCardFor(update)).toBeNull();
    }
  });

  it("follows the restart through its steps and says how it ended", () => {
    const restarting: UiWorkspaceUpdate = {
      ...VULNERABLE,
      kernel: { ...VULNERABLE.kernel, activity: "RESTARTING" },
    };
    expect(updatePillFor(restarting, false, false, false)).toMatchObject({
      state: "kernel-restarting",
      isDotPulsing: true,
    });
    expect(updateBadgeFor(restarting, false)).toMatchObject({ state: "kernel-restarting", isSpinnerShown: true });
    expect(kernelCardFor(restarting)).toMatchObject({ state: "in-progress", actionLabel: null });
    expect(kernelCardFor(restarting)?.line).toContain("Every chat");

    const failed: UiWorkspaceUpdate = {
      ...VULNERABLE,
      kernel: { ...VULNERABLE.kernel, failure: "Couldn't stop the machine: vm busy" },
    };
    expect(kernelCardFor(failed)).toMatchObject({
      state: "failed",
      line: "Couldn't stop the machine: vm busy",
      actionLabel: "Try again",
    });
    expect(updatePillFor(failed, false, false, false)?.state).toBe("kernel-update");

    const landed: UiWorkspaceUpdate = {
      ...VULNERABLE,
      kernel: {
        ...VULNERABLE.kernel,
        status: "FIXED",
        running_kernel: "6.12.113+deb13-cloud-arm64",
        is_fix_offered: false,
        is_fix_landed: true,
      },
    };
    expect(kernelCardFor(landed)).toMatchObject({ state: "landed", actionLabel: null });
    expect(kernelCardFor(landed)?.line).toContain("6.12.113+deb13-cloud-arm64");
    expect(updatePillFor(landed, false, false, false)).toBeNull();
    expect(updateBadgeFor(landed, false)).toBeNull();
  });

  it("withholds the template actions while the machine restarts for its kernel", () => {
    const restarting: UiWorkspaceUpdate = {
      ...OUT_OF_DATE_UPDATE,
      kernel: { ...VULNERABLE.kernel, activity: "RESTARTING" },
    };
    const status = updateTabStatusFor(restarting, false, false, false, "");
    expect(status.situation).toBe("offered");
    expect(updateTabActionsFor(restarting, status, false, "")).toEqual([]);
  });

  it("holds the kernel pill back while a template run is in flight", () => {
    const running: UiWorkspaceUpdate = { ...VULNERABLE, activity: "RUNNING", chat_agent_id: CHAT };
    expect(updatePillFor(running, true, false, true)?.state).toBe("updating");
  });

  it("ranks the restart under way above the last run's outcome, on the row as on the pill", () => {
    const restartingAfterFailure: UiWorkspaceUpdate = {
      ...VULNERABLE,
      verdict: "STUCK",
      chat_agent_id: CHAT,
      kernel: { ...VULNERABLE.kernel, activity: "RESTARTING" },
    };
    expect(updateBadgeFor(restartingAfterFailure, false)?.state).toBe("kernel-restarting");
    expect(updatePillFor(restartingAfterFailure, false, false, true)?.state).toBe("kernel-restarting");
  });
});

/** Two hours after the machine of `machineRow()` last read its channel. */
const MACHINE_NOW_MS = Date.parse("2026-12-01T12:00:00Z");
const ON_A_COMPUTER = { nowMs: MACHINE_NOW_MS, isRestartOffered: false };
const ON_THE_WEB = { nowMs: MACHINE_NOW_MS, isRestartOffered: true };
const OFFERED = machineRow({ candidate_version: "0.3.0", is_update_available: true });
/** A run to 0.3.0 that is under way. */
const UNDER_WAY = machineUpdateRun({ finished_at: null, outcome: null });

/** The words no reader of the card is shown: how the machine's software is built and delivered. */
const JARGON = /doorway|\bapt\b|package|repository|\bdeb\b|systemd/i;

describe("the machine software card", () => {
  it("is not drawn for a machine that does not update itself", () => {
    expect(machineCardFor(null, ON_A_COMPUTER)).toBeNull();
    expect(machineCardFor(null, ON_THE_WEB)).toBeNull();
  });

  it("says the version an up-to-date machine runs and when it last checked, and offers to check again", () => {
    expect(machineCardFor(machineRow(), ON_A_COMPUTER)).toEqual({
      state: "up-to-date",
      tone: "success",
      icon: "check",
      line: "This workspace's machine is up to date, on version 0.2.0. Last checked 2 hours ago.",
      note: null,
      details: null,
      actions: [{ kind: "check", label: "Check again", variant: "secondary" }],
    });
  });

  it("names the version on offer, with Update and what taking it interrupts", () => {
    expect(machineCardFor(OFFERED, ON_A_COMPUTER)).toEqual({
      state: "available",
      tone: "info",
      icon: "arrow-up",
      line: "Version 0.3.0 is available. This workspace's machine runs version 0.2.0.",
      note: MACHINE_UPDATE_INTERRUPTION_NOTE,
      details: null,
      actions: [{ kind: "update", label: "Update", variant: "primary", version: "0.3.0" }],
    });
    expect(MACHINE_UPDATE_INTERRUPTION_NOTE).toBe(
      "Requests this workspace's agents are sending to connected services are interrupted for a few seconds while " +
        "it updates.",
    );
  });

  it("says an update that takes the machine past the security floor includes a security fix", () => {
    const card = machineCardFor({ ...OFFERED, is_security_update: true }, ON_A_COMPUTER);

    expect(card).toMatchObject({
      state: "available",
      tone: "warn",
      line: "Version 0.3.0 is available, with a security fix. This workspace's machine runs version 0.2.0.",
    });
  });

  it.each([
    ["DOWNLOADING", "Downloading version 0.3.0. Nothing is interrupted yet."],
    [
      "INSTALLING",
      "Installing version 0.3.0. Requests this workspace's agents are sending to connected services are interrupted " +
        "for a few seconds.",
    ],
    ["VERIFYING", "Installed version 0.3.0. Checking that it started correctly."],
    ["ROLLING_BACK", "The update to version 0.3.0 didn't start correctly. Going back to version 0.2.0."],
  ])("says what a run is doing while it is %s, and offers nothing", (activity, line) => {
    const card = machineCardFor({ ...OFFERED, activity, last_run: UNDER_WAY }, ON_A_COMPUTER);

    expect(card).toEqual({ state: "running", tone: "info", icon: "spinner", line, note: null, details: null, actions: [] });
  });

  it("says a start this window sent is starting, before the machine has answered it", () => {
    const card = machineCardFor({ ...OFFERED, pending_start_version: "0.3.0" }, ON_A_COMPUTER);

    expect(card).toMatchObject({ state: "running", line: "Starting the update to version 0.3.0…", actions: [] });
  });

  it("says the machine was updated, until the notice is put away", () => {
    const updated = machineRow({ installed_version: "0.3.0", candidate_version: "0.3.0", last_run: machineUpdateRun() });

    expect(machineCardFor(updated, ON_A_COMPUTER)).toEqual({
      state: "updated",
      tone: "success",
      icon: "check",
      line: "This workspace's machine software was updated to version 0.3.0.",
      note: null,
      details: null,
      actions: [{ kind: "dismiss", label: "Dismiss", variant: "ghost" }],
    });
    expect(machineCardFor({ ...updated, is_run_notice_dismissed: true }, ON_A_COMPUTER)).toMatchObject({
      state: "up-to-date",
      line: "This workspace's machine is up to date, on version 0.3.0. Last checked 2 hours ago.",
    });
  });

  it("offers a newer version in place of the notice of an update that went well", () => {
    // The run took it to 0.3.0, and its channel has moved to 0.4.0 since.
    const offeredMore = machineRow({
      installed_version: "0.3.0",
      candidate_version: "0.4.0",
      is_update_available: true,
      is_security_update: true,
      last_run: machineUpdateRun(),
    });

    expect(machineCardFor(offeredMore, ON_A_COMPUTER)).toMatchObject({
      state: "available",
      line: "Version 0.4.0 is available, with a security fix. This workspace's machine runs version 0.3.0.",
      actions: [{ kind: "update", label: "Update", variant: "primary", version: "0.4.0" }],
    });
    // The pill opens the tab for that update, so the tab has to hold its button.
    expect(updatePillFor({ ...CURRENT, machine: offeredMore }, false, false, false)?.state).toBe(
      "machine-security-update",
    );
  });

  it("says nothing of an update the machine has moved on from since", () => {
    // The run took it to 0.3.0, and something else has taken it further.
    const later = machineRow({ installed_version: "0.4.0", candidate_version: "0.4.0", last_run: machineUpdateRun() });

    expect(machineCardFor(later, ON_A_COMPUTER)?.state).toBe("up-to-date");
  });

  it("says nothing of an update that went back once the machine no longer runs the version it went back to", () => {
    // It went back to 0.2.0, and something else has installed 0.3.0 on it since.
    const later = machineRow({
      installed_version: "0.3.0",
      candidate_version: "0.3.0",
      last_run: machineUpdateRun({ outcome: "ROLLED_BACK", reason: "NOT_SERVING_AFTER_INSTALL" }),
    });

    expect(machineCardFor(later, ON_A_COMPUTER)?.state).toBe("up-to-date");
  });

  it("says the machine went back to its previous version, with the details and a second try", () => {
    const wentBack = machineRow({
      candidate_version: "0.3.0",
      is_update_available: true,
      last_run: machineUpdateRun({
        outcome: "ROLLED_BACK",
        reason: "NOT_SERVING_AFTER_INSTALL",
        log_tail: "Setting up the new version ...\nIt did not answer.\n",
      }),
    });

    expect(machineCardFor(wentBack, ON_A_COMPUTER)).toEqual({
      state: "went-back",
      tone: "error",
      icon: "alert",
      line: "The update to version 0.3.0 didn't start correctly, so this workspace's machine went back to version 0.2.0.",
      note: null,
      details: "Setting up the new version ...\nIt did not answer.\n",
      actions: [
        { kind: "update", label: "Try again", variant: "primary", version: "0.3.0" },
        { kind: "dismiss", label: "Dismiss", variant: "ghost" },
      ],
    });
  });

  it("offers the version the machine is offered now by its name, when that is another than the one that went back", () => {
    const wentBack = machineRow({
      candidate_version: "0.3.1",
      is_update_available: true,
      last_run: machineUpdateRun({ outcome: "ROLLED_BACK", reason: "INSTALL_FAILED" }),
    });
    const card = machineCardFor(wentBack, ON_A_COMPUTER);

    expect(card?.line).toBe(
      "The update to version 0.3.0 couldn't be installed, so this workspace's machine went back to version 0.2.0.",
    );
    expect(card?.actions[0]).toEqual({ kind: "update", label: "Update to 0.3.1", variant: "primary", version: "0.3.1" });
  });

  it("tries the version that went back again when the machine names no other", () => {
    const wentBack = machineRow({ last_run: machineUpdateRun({ outcome: "ROLLED_BACK", reason: null }) });

    expect(machineCardFor(wentBack, ON_A_COMPUTER)?.actions[0]).toMatchObject({ kind: "update", version: "0.3.0" });
  });

  it.each([
    [
      "REPOSITORY_NOT_REACHED",
      "The update to version 0.3.0 didn't start: this workspace's machine couldn't reach Imbue's update server. " +
        "Nothing was changed.",
    ],
    [
      "REPOSITORY_REFUSED",
      "The update to version 0.3.0 didn't start: this workspace's machine couldn't verify what Imbue's update server " +
        "sent. Nothing was changed.",
    ],
    ["VERSION_NOT_FOUND", "The update didn't start: version 0.3.0 is no longer offered. Nothing was changed."],
    [
      "NOT_NEWER",
      "The update didn't start: version 0.3.0 isn't newer than what this workspace's machine runs. Nothing was changed.",
    ],
    ["INSTALL_FAILED", "The update to version 0.3.0 couldn't be installed. This workspace's machine runs version 0.2.0."],
    [
      "NO_WAY_BACK",
      "The update to version 0.3.0 didn't start correctly, and this workspace's machine couldn't go back to version " +
        "0.2.0. Its agents' requests to connected services may fail until a newer version is installed.",
    ],
  ])("says why an update that ended as failed for %s could not be made, with the details", (reason, line) => {
    const failed = machineRow({ last_run: machineUpdateRun({ outcome: "FAILED", reason, log_tail: "E: it failed\n" }) });

    expect(machineCardFor(failed, ON_A_COMPUTER)).toEqual({
      state: "failed",
      tone: "error",
      icon: "alert",
      line,
      note: null,
      details: "E: it failed\n",
      actions: [{ kind: "dismiss", label: "Dismiss", variant: "ghost" }],
    });
  });

  it("offers a second try of a failed update while the machine is still offered one", () => {
    const failed = { ...OFFERED, last_run: machineUpdateRun({ outcome: "FAILED", reason: "REPOSITORY_NOT_REACHED" }) };

    expect(machineCardFor(failed, ON_A_COMPUTER)?.actions).toEqual([
      { kind: "update", label: "Try again", variant: "primary", version: "0.3.0" },
      { kind: "dismiss", label: "Dismiss", variant: "ghost" },
    ]);
  });

  it("offers the version the machine is offered now by its name, after a failed update to another", () => {
    const failed = machineRow({
      candidate_version: "0.3.1",
      is_update_available: true,
      last_run: machineUpdateRun({ outcome: "FAILED", reason: "VERSION_NOT_FOUND" }),
    });
    const card = machineCardFor(failed, ON_A_COMPUTER);

    expect(card?.line).toBe("The update didn't start: version 0.3.0 is no longer offered. Nothing was changed.");
    expect(card?.actions).toEqual([
      { kind: "update", label: "Update to 0.3.1", variant: "primary", version: "0.3.1" },
      { kind: "dismiss", label: "Dismiss", variant: "ghost" },
    ]);
  });

  it("offers no details for a run that printed nothing", () => {
    const failed = machineRow({ last_run: machineUpdateRun({ outcome: "FAILED", reason: "NOT_NEWER", log_tail: "" }) });

    expect(machineCardFor(failed, ON_A_COMPUTER)?.details).toBeNull();
  });

  it("shows a reason and an outcome this build does not know, and offers a second try for the reason alone", () => {
    const unknownReason = { ...OFFERED, last_run: machineUpdateRun({ outcome: "FAILED", reason: "DISK_FULL" }) };
    const unknownOutcome = { ...OFFERED, last_run: machineUpdateRun({ outcome: "PARTLY_UPDATED", reason: "DISK_FULL" }) };

    expect(machineCardFor(unknownReason, ON_A_COMPUTER)).toMatchObject({
      state: "failed",
      line: "The update to version 0.3.0 didn't finish (DISK_FULL). This workspace's machine runs version 0.2.0.",
      // The run failed, whatever the reason, and the machine is still offered the version.
      actions: [
        { kind: "update", label: "Try again", variant: "primary", version: "0.3.0" },
        { kind: "dismiss", label: "Dismiss", variant: "ghost" },
      ],
    });
    expect(machineCardFor(unknownOutcome, ON_A_COMPUTER)).toMatchObject({
      state: "failed",
      line: "The update to version 0.3.0 ended in a way this version of Imbue Studio doesn't know (PARTLY_UPDATED).",
      actions: [{ kind: "dismiss", label: "Dismiss", variant: "ghost" }],
    });
  });

  it("goes back to what is on offer once the notice of a run that did not update is put away", () => {
    const failed = {
      ...OFFERED,
      is_run_notice_dismissed: true,
      last_run: machineUpdateRun({ outcome: "ROLLED_BACK", reason: null }),
    };

    expect(machineCardFor(failed, ON_A_COMPUTER)?.state).toBe("available");
  });

  it("says a run stopped before it finished, and takes it up again with the version it was for", () => {
    const stalled = machineRow({
      candidate_version: "0.3.1",
      is_update_available: true,
      activity: "STALLED",
      last_run: machineUpdateRun({ finished_at: null, outcome: null, log_tail: "Unpacking ...\n" }),
    });

    expect(machineCardFor(stalled, ON_A_COMPUTER)).toEqual({
      state: "stalled",
      tone: "warn",
      icon: "alert",
      line: "The update to version 0.3.0 stopped before it finished.",
      note: null,
      details: "Unpacking ...\n",
      // Not the version on offer now: the machine refuses another while this one is unfinished.
      actions: [{ kind: "update", label: "Try again", variant: "primary", version: "0.3.0" }],
    });
  });

  it("offers the version on offer, or a check, for a stopped run the machine names no version of", () => {
    const stalled = machineRow({ activity: "STALLED", last_run: null });
    const card = {
      state: "stalled",
      tone: "warn",
      icon: "alert",
      line: "An update of this workspace's machine software stopped before it finished. It runs version 0.2.0.",
      note: null,
      details: null,
    };

    expect(machineCardFor(stalled, ON_A_COMPUTER)).toEqual({
      ...card,
      actions: [{ kind: "check", label: "Check again", variant: "secondary" }],
    });
    expect(
      machineCardFor({ ...stalled, candidate_version: "0.3.0", is_update_available: true }, ON_A_COMPUTER),
    ).toEqual({
      ...card,
      actions: [{ kind: "update", label: "Update to 0.3.0", variant: "primary", version: "0.3.0" }],
    });
  });

  it.each([
    [
      "REPOSITORY_NOT_REACHED",
      "This workspace's machine couldn't reach Imbue's update server to check for a newer version. It runs version 0.2.0.",
    ],
    [
      "REPOSITORY_REFUSED",
      "This workspace's machine couldn't verify what Imbue's update server sent, so it doesn't know whether a newer " +
        "version is out. It runs version 0.2.0.",
    ],
    ["PROXY_REFUSED", "This workspace's machine couldn't check for a newer version (PROXY_REFUSED). It runs version 0.2.0."],
  ])("says a machine could not be checked for %s, and offers to check again", (checkFailure, line) => {
    expect(machineCardFor(machineRow({ check_failure: checkFailure }), ON_A_COMPUTER)).toEqual({
      state: "check-failed",
      tone: "warn",
      icon: "question",
      line,
      note: null,
      details: null,
      actions: [{ kind: "check", label: "Check again", variant: "secondary" }],
    });
  });

  it("still offers the version a machine found before a check that failed", () => {
    const card = machineCardFor({ ...OFFERED, check_failure: "REPOSITORY_NOT_REACHED" }, ON_A_COMPUTER);

    expect(card?.state).toBe("available");
  });

  it("says a machine that never checked has not, and offers a check", () => {
    const never = machineRow({ candidate_version: null, checked_at: null });

    expect(machineCardFor(never, ON_A_COMPUTER)).toMatchObject({
      state: "unchecked",
      line: "This workspace's machine runs version 0.2.0. It hasn't checked for a newer one yet.",
      actions: [{ kind: "check", label: "Check now", variant: "secondary" }],
    });
  });

  it("says a check is under way, the machine's own or one this window asked for, and offers nothing meanwhile", () => {
    for (const checking of [machineRow({ activity: "CHECKING" }), machineRow({ is_check_pending: true })])
      expect(machineCardFor(checking, ON_A_COMPUTER)).toEqual({
        state: "checking",
        tone: "info",
        icon: "spinner",
        line: "Checking for a newer version…",
        note: null,
        details: null,
        actions: [],
      });
  });

  it("shows a word for what the machine is doing that this build does not know, and offers nothing on it", () => {
    const card = machineCardFor({ ...OFFERED, activity: "REBOOTING" }, ON_A_COMPUTER);

    expect(card).toMatchObject({
      state: "busy",
      line: "This workspace's machine is busy with its software (REBOOTING). It runs version 0.2.0.",
      actions: [],
    });
  });

  it("says the workspace has to be running for a machine that cannot be reached, whatever it last said", () => {
    for (const lastSaid of [machineRow(), OFFERED, machineRow({ last_run: machineUpdateRun() })])
      expect(machineCardFor({ ...lastSaid, reach: "NOT_REACHED" }, ON_THE_WEB)).toEqual({
        state: "unreachable",
        tone: "warn",
        icon: "alert",
        line:
          "Imbue Studio couldn't reach this workspace's machine to see how its software stands. The workspace has to " +
          "be running.",
        note: null,
        details: null,
        actions: [],
      });
  });

  it("offers the restart of the workspace for a machine lost during an update, where that is the way to it", () => {
    const lost = { ...OFFERED, activity: "INSTALLING", last_run: UNDER_WAY, reach: "LOST_DURING_RUN" as const };

    expect(machineCardFor(lost, ON_THE_WEB)).toEqual({
      state: "unreachable",
      tone: "warn",
      icon: "alert",
      line:
        "This workspace's machine hasn't answered since the update of its software began. The workspace has to be " +
        "running. If it is, restarting the workspace may bring the machine back.",
      note: null,
      details: null,
      actions: [{ kind: "restart-workspace", label: "Restart workspace", variant: "secondary" }],
    });
    expect(machineCardFor(lost, ON_A_COMPUTER)).toMatchObject({
      state: "unreachable",
      line:
        "This workspace's machine hasn't answered since the update of its software began. The workspace has to be " +
        "running.",
      actions: [],
    });
  });

  it("names a machine that has not said which version it runs as on an unknown one", () => {
    const card = machineCardFor(machineRow({ installed_version: "", checked_at: null }), ON_A_COMPUTER);

    expect(card?.line).toBe("This workspace's machine runs an unknown version. It hasn't checked for a newer one yet.");
  });

  it("leaves out when a machine last checked when the time it names cannot be read", () => {
    const card = machineCardFor(machineRow({ checked_at: "soon" }), ON_A_COMPUTER);

    expect(card?.line).toBe("This workspace's machine is up to date, on version 0.2.0.");
  });

  it("says nothing in the words the machine's software is built and delivered in", () => {
    const failures = [
      "REPOSITORY_NOT_REACHED",
      "REPOSITORY_REFUSED",
      "VERSION_NOT_FOUND",
      "NOT_NEWER",
      "INSTALL_FAILED",
      "NOT_SERVING_AFTER_INSTALL",
      "NO_WAY_BACK",
    ];
    const rows: MachineUpdateRow[] = [
      machineRow(),
      OFFERED,
      { ...OFFERED, is_security_update: true },
      { ...OFFERED, pending_start_version: "0.3.0" },
      machineRow({ candidate_version: null, checked_at: null }),
      machineRow({ activity: "CHECKING" }),
      machineRow({ check_failure: "REPOSITORY_NOT_REACHED" }),
      machineRow({ check_failure: "REPOSITORY_REFUSED" }),
      machineRow({ reach: "NOT_REACHED" }),
      machineRow({ reach: "LOST_DURING_RUN" }),
      machineRow({ activity: "STALLED", last_run: UNDER_WAY }),
      machineRow({ activity: "STALLED", last_run: null }),
      machineRow({ installed_version: "0.3.0", last_run: machineUpdateRun() }),
      ...["DOWNLOADING", "INSTALLING", "VERIFYING", "ROLLING_BACK"].map((activity) =>
        machineRow({ activity, last_run: UNDER_WAY }),
      ),
      ...failures.flatMap((reason) => [
        machineRow({ last_run: machineUpdateRun({ outcome: "FAILED", reason }) }),
        machineRow({ last_run: machineUpdateRun({ outcome: "ROLLED_BACK", reason }) }),
      ]),
    ];

    for (const row of rows) {
      const card = machineCardFor(row, ON_THE_WEB);
      const said = [card?.line, card?.note, ...(card?.actions ?? []).map((action) => action.label)].join(" ");
      expect(said, said).not.toMatch(JARGON);
    }
  });
});

describe("the titlebar pill of a machine whose software is below the security floor", () => {
  const BELOW_FLOOR = machineRow({ candidate_version: "0.3.0", is_update_available: true, is_security_update: true });

  it("asks for the machine's update, and opens the Updates tab", () => {
    expect(updatePillFor({ ...CURRENT, machine: BELOW_FLOOR }, false, false, false)).toEqual({
      state: "machine-security-update",
      label: "Security update available",
      tone: "attention",
      dot: "warning",
      isDotPulsing: false,
      tooltip: "An update for this workspace's machine software is available, which includes a security fix.",
      target: "tab",
    });
  });

  it("asks nothing for an update that is no security update, or for a machine with none", () => {
    expect(updatePillFor({ ...CURRENT, machine: OFFERED }, false, false, false)).toBeNull();
    expect(updatePillFor({ ...CURRENT, machine: machineRow() }, false, false, false)).toBeNull();
    expect(updatePillFor({ ...CURRENT, machine: null }, false, false, false)).toBeNull();
    expect(updatePillFor(CURRENT, false, false, false)).toBeNull();
  });

  it("stands down while the machine is updating, starting, checking, or cannot be reached", () => {
    for (const machine of [
      { ...BELOW_FLOOR, activity: "INSTALLING", last_run: UNDER_WAY },
      { ...BELOW_FLOOR, pending_start_version: "0.3.0" },
      { ...BELOW_FLOOR, activity: "CHECKING" },
      { ...BELOW_FLOOR, is_check_pending: true },
      { ...BELOW_FLOOR, reach: "NOT_REACHED" as const },
      { ...BELOW_FLOOR, reach: "LOST_DURING_RUN" as const },
    ])
      expect(updatePillFor({ ...CURRENT, machine }, false, false, false)).toBeNull();
  });

  it("lets the workspace's own update, and its kernel's restart, go first", () => {
    expect(updatePillFor({ ...BEHIND, machine: BELOW_FLOOR }, false, false, false)?.state).toBe("out-of-date");
    expect(updatePillFor({ ...SECURITY, machine: BELOW_FLOOR }, false, false, false)?.state).toBe("security-update");
    const kernel = { status: "VULNERABLE", is_fix_offered: true } as const;
    expect(updatePillFor({ ...CURRENT, kernel, machine: BELOW_FLOOR }, false, false, false)?.state).toBe("kernel-update");
  });

  it("asks for the machine's update beside a release of the workspace the owner skipped, and one auto-update will take", () => {
    const skipped = { ...BEHIND, is_update_skipped: true, machine: BELOW_FLOOR };
    // The third argument turns auto-update on, which takes the workspace's own update with nobody asking.
    expect(updatePillFor(skipped, false, false, false)?.state).toBe("machine-security-update");
    expect(updatePillFor({ ...BEHIND, machine: BELOW_FLOOR }, false, true, false)?.state).toBe("machine-security-update");
    expect(updatePillFor({ ...BEHIND, is_update_skipped: true, machine: OFFERED }, false, false, false)).toBeNull();
    expect(updatePillFor({ ...BEHIND, machine: OFFERED }, false, true, false)).toBeNull();
  });

  it("says nothing on a workspace this build is too old for, whose tab draws no card", () => {
    const tooNew: UiWorkspaceUpdate = {
      ...CURRENT,
      availability: "UNKNOWN",
      unknown_reason: "NEWER_WORKSPACE",
      machine: BELOW_FLOOR,
    };

    expect(updatePillFor(tooNew, false, false, false)).toBeNull();
  });

  it("puts the pill's dot on the Updates entry", () => {
    expect(updateNavDotFor(updatePillFor({ ...CURRENT, machine: BELOW_FLOOR }, false, false, false))).toBe("warning");
  });
});
