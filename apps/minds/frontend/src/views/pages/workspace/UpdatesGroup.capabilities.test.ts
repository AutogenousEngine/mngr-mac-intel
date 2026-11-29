// The Updates tab's machine software card on a platform with no computer of
// the user's behind it: its only way to a workspace's machine is through the
// workspace, so restarting the workspace is what it offers for a machine
// that stopped answering during an update.

import m from "mithril";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearAppContextForTests, registerAppContext } from "../../../app-context";
import { AutoUpdatePromptModel } from "../../../models/autoUpdatePrompt";
import { createEmptyStores } from "../../../models/boot";
import { recoveryRoute } from "../../../models/create";
import type { PlatformAdapter } from "../../../platform/adapter";
import type { Capabilities } from "../../../platform/capabilities";
import { machineUpdateRun } from "../../../platform/machine/fixtures.testing";
import { machineUpdateRow } from "../../../platform/workspace/machineUpdate.testing";
import type { MachineUpdateRow } from "../../../platform/workspace/machineUpdateRow";
import type { AnyVnode } from "../../../testing";
import {
  allText,
  attrsOf,
  byId,
  collectVnodes,
  jsonResponse,
  platformOverFetch,
  renderDeep,
  withoutComputer,
} from "../../../testing";
import { ShellState } from "../../shell/shell-state";
import { UpdatesGroup } from "./UpdatesGroup";

// The adapter the tab finds as the running app's. The singletons a module
// makes as it is imported take the real one, as they do in the app.
const running = vi.hoisted(() => ({
  platform: null as PlatformAdapter | null,
}));
vi.mock("../../../platform/current", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../platform/current")>();
  return { getPlatform: () => running.platform ?? original.getPlatform() };
});

const AGENT = "agent-" + "b".repeat(8);
const SETTINGS_ROUTE = `/settings?workspace=${AGENT}&tab=workspace&group=updates`;

/** The machine's part of a row for a machine that was installing 0.3.0 when it was last read. */
function installing(overrides: Partial<MachineUpdateRow> = {}): MachineUpdateRow {
  return machineUpdateRow({
    candidate_version: "0.3.0",
    is_update_available: true,
    activity: "INSTALLING",
    last_run: machineUpdateRun({ finished_at: null, outcome: null }),
    ...overrides,
  });
}

/** The tab of a workspace whose machine reads as `machine`, on a platform with no computer and the capabilities given back. */
function drawn(machine: MachineUpdateRow, capabilities: Partial<Capabilities> = {}) {
  const fetchImpl = (): Promise<Response> => Promise.resolve(jsonResponse({}));
  vi.stubGlobal("fetch", fetchImpl);
  running.platform = withoutComputer(platformOverFetch(fetchImpl as typeof fetch), capabilities);
  const stores = createEmptyStores();
  const shell = new ShellState(
    stores,
    undefined,
    new AutoUpdatePromptModel(running.platform, () => Promise.resolve(false), () => undefined),
  );
  registerAppContext({ stores, shell });
  stores.updates.applyUpdatesMessage({
    type: "workspace_updates",
    updates: {
      [AGENT]: {
        availability: "UP_TO_DATE",
        current_version: "minds-v0.4.1",
        supported_version: "minds-v0.4.1",
        activity: "IDLE",
        machine,
      },
    },
    update_window: "2:00 AM-5:00 AM",
  });
  vi.spyOn(m.route, "get").mockReturnValue(SETTINGS_ROUTE);
  const routeSet = vi.spyOn(m.route, "set").mockImplementation(() => undefined);
  vi.spyOn(m, "redraw").mockImplementation(() => undefined);
  const instance = UpdatesGroup() as unknown as m.Component;
  const vnode = m(instance, { agentId: AGENT } as unknown as m.Attributes) as m.Vnode;
  (instance.oninit as (v: m.Vnode) => void).call(instance, vnode);
  const view = renderDeep((instance.view as unknown as (v: m.Vnode) => m.Children).call(instance, vnode)) as AnyVnode;
  return { card: byId(view, "ws-machine-card") as AnyVnode, routeSet };
}

function buttonsOf(card: AnyVnode): AnyVnode[] {
  return collectVnodes(card).filter((vnode) => vnode.tag === "button" && typeof attrsOf(vnode).onclick === "function");
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  clearAppContextForTests();
  running.platform = null;
});

describe("the machine software card where the workspace is the only way to its machine", () => {
  it("offers to restart the workspace of a machine that stopped answering during an update, through recovery", () => {
    const { card, routeSet } = drawn(installing({ reach: "LOST_DURING_RUN" }));

    expect(allText(byId(card, "ws-machine-line"))).toBe(
      "This workspace's machine hasn't answered since the update of its software began. The workspace has to be " +
        "running. If it is, restarting the workspace may bring the machine back.",
    );
    const buttons = buttonsOf(card);
    expect(buttons.map((button) => allText(button.children).trim())).toEqual(["Restart workspace"]);

    (attrsOf(buttons[0]).onclick as () => void)();

    // Recovery restarts it, through whatever runs the workspace's machine, and comes back to this tab.
    expect(routeSet).toHaveBeenCalledWith(recoveryRoute(AGENT, SETTINGS_ROUTE, "restart"));
  });

  it("offers no restart for a machine that is only not reached, with no update under way", () => {
    const { card } = drawn(installing({ activity: "IDLE", last_run: null, reach: "NOT_REACHED" }));

    expect(allText(byId(card, "ws-machine-line"))).toContain("The workspace has to be running.");
    expect(buttonsOf(card)).toEqual([]);
  });

  it("offers no restart once the platform has a computer, which reaches the machine by itself", () => {
    const { card } = drawn(installing({ reach: "LOST_DURING_RUN" }), { hasComputer: true });

    expect(allText(byId(card, "ws-machine-line"))).not.toContain("restarting the workspace");
    expect(buttonsOf(card)).toEqual([]);
  });
});
