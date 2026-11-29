// What a test hands a tracker of updates in place of the app's timers and of
// a workspace's held settings. Deliberately NOT named *.test.ts so vitest
// does not collect it.

import type {
  UiWorkspaceUpdateFacts,
  UiWorkspaceUpdateFactsMessage,
} from "../feed/messages";
import type { HeldSettingsWrite } from "./heldSettings";

/** A wait a tracker asked for, which a test ends with `tick`. */
export interface ScheduledWait {
  tick: () => void;
  milliseconds: number;
}

/** A scheduler that runs nothing by itself: `scheduled` holds each wait
 * that was asked for and has neither ended nor been called off. */
export function recordingScheduler() {
  const scheduled: ScheduledWait[] = [];
  const schedule = (tick: () => void, milliseconds: number): (() => void) => {
    const forget = () => {
      const index = scheduled.indexOf(entry);
      if (index >= 0) scheduled.splice(index, 1);
    };
    const entry = {
      tick: () => {
        forget();
        tick();
      },
      milliseconds,
    };
    scheduled.push(entry);
    return forget;
  };
  return { scheduled, schedule };
}

/** What a write of a workspace's held settings came to when every part was written. */
export function everyPartWritten(): HeldSettingsWrite {
  return {
    reach: "ASKED",
    profile: { outcome: "WRITTEN", detail: "" },
    timezone: { outcome: "WRITTEN", detail: "" },
    updateSettings: { outcome: "WRITTEN", detail: "" },
    failureDetail: "",
  };
}

/** The facts a tracker is handed of each workspace, each with no row handed
 * over unless `known` holds one, for an account with auto-update off. */
export function workspaceFacts(
  byWorkspace: Record<string, Partial<UiWorkspaceUpdateFacts>>,
): UiWorkspaceUpdateFactsMessage {
  return {
    facts: Object.fromEntries(
      Object.entries(byWorkspace).map(([workspaceId, known]) => [
        workspaceId,
        { row_state: null, ...known },
      ]),
    ),
    update_window: "1:00 AM-3:00 AM",
    update_window_start_hour: 1,
    update_window_end_hour: 3,
    is_auto_update_enabled: false,
  };
}
