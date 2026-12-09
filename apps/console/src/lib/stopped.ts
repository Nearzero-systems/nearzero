import { personLeftText, stoppedThingText } from "@nearzero/shared/browser";
import type { StoppedNotice } from "./data/index.ts";
import { dashboardPath, servicePath, settingsPath } from "./routes.ts";

/**
 * The bell's cards for channels and shared-volume schedules whose person left the workspace
 * (spec 32.28f), for owners and admins: what stopped, why, and where to take it over.
 */
export interface StoppedCard {
  id: string;
  /** "Channel Ops" or "Backups of data (web)". */
  title: string;
  /** "Stopped: Mia left the workspace". */
  line: string;
  href: string;
}

export function stoppedCard(workspace: string, notice: StoppedNotice): StoppedCard {
  const href =
    notice.kind === "channel"
      ? settingsPath(workspace, "channels")
      : notice.place && notice.serviceId
        ? servicePath(
            workspace,
            notice.place.projectId,
            notice.place.environmentId,
            notice.serviceId,
            "backups",
          )
        : dashboardPath(workspace);
  return {
    id: notice.id,
    title: stoppedThingText(notice),
    line: personLeftText(notice.personName),
    href,
  };
}
