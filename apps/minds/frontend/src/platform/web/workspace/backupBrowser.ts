// A workspace's backups on the web: the workspace lists them and builds a
// download itself, over its own routes. The download is fetched by a frame of
// the page at the workspace's address, which carries the workspace's session
// there, so the browser saves the file as it arrives.

import {
  BACKUP_WORKSPACE_UNREACHED_CODE,
  startBackupExport,
} from "../../workspace/backups";
import { listBackupsThroughRoutes } from "../../workspace/backupBrowser";
import type {
  BackupDownload,
  WorkspaceBackupBrowser,
} from "../../workspace/backupBrowser";
import type { WorkspaceRoutes } from "../../workspace/routes";
import type { WorkspaceReach } from "./reach";
import { MANAGED_FROM_DESKTOP_CODE, needsDesktopUpdate } from "./routeOnly";
import type { RouteOnly } from "./routeOnly";

export const BACKUPS_LISTED_AFTER_UPDATE_SENTENCE =
  "This workspace is on a version from before it listed its backups. Update it from the Imbue Studio desktop app to see them here.";
export const PREVIOUS_STORAGE_DOWNLOAD_SENTENCE =
  "A backup at a workspace's previous storage is downloaded from the Imbue Studio desktop app.";

const PREVIOUS_STORAGE_DOWNLOAD: BackupDownload = {
  kind: "FAILED",
  failure: {
    ok: false,
    status: 409,
    body: {
      error: PREVIOUS_STORAGE_DOWNLOAD_SENTENCE,
      code: MANAGED_FROM_DESKTOP_CODE,
    },
  },
};

export interface WebBackupBrowserDeps {
  readonly routes: WorkspaceRoutes;
  readonly routeOnly: RouteOnly;
  readonly reach: Pick<WorkspaceReach, "ensureOwner">;
}

export function createWebBackupBrowser(
  deps: WebBackupBrowserDeps,
): WorkspaceBackupBrowser {
  const { routes, routeOnly, reach } = deps;
  return {
    list: (workspaceId, query) =>
      routeOnly(workspaceId, "backups.snapshots.read", {
        route: () => listBackupsThroughRoutes(routes, workspaceId, query),
        olderTemplate: () =>
          needsDesktopUpdate(BACKUPS_LISTED_AFTER_UPDATE_SENTENCE),
      }),
    download: async (workspaceId, snapshotId, repositoryId) => {
      if (repositoryId !== null) return PREVIOUS_STORAGE_DOWNLOAD;
      const reserved = await routeOnly(workspaceId, "backups.export.start", {
        route: () => startBackupExport(routes, workspaceId, snapshotId),
      });
      if (!reserved.ok) return { kind: "FAILED", failure: reserved };
      const owner = await reach.ensureOwner(workspaceId);
      if (!owner.isOwner)
        return {
          kind: "FAILED",
          failure: {
            ok: false,
            status: 502,
            body: {
              error: "Could not reach this workspace to download its backup.",
              detail: owner.detail,
              code: BACKUP_WORKSPACE_UNREACHED_CODE,
            },
            answeredBy: "upstream",
          },
        };
      return {
        kind: "FRAME",
        url: `${owner.shellOrigin}${reserved.body.path}`,
      };
    },
  };
}
