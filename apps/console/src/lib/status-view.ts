import {
  lastCheckedText,
  overallText,
  overallTone,
  type PublicStatusPage,
  recentDowntime,
  STATUS_DAYS,
  stateText,
  statusDays,
  statusUptimeText,
  uptimePercent,
} from "@nearzero/shared/browser";

/**
 * What the public status page shows (spec 47.1), worked out from its data at `now` in the time
 * zone this runs in: the server's for the first paint, the visitor's once the page's script runs.
 * The page (pages/status/[name].astro) and its script (client/status-page.ts) both draw this.
 */
export function statusView(page: PublicStatusPage, now: number) {
  return {
    title: page.title,
    overall: overallText(page.services),
    tone: overallTone(page.services),
    checked: lastCheckedText(page.checkedAt, now),
    services: page.services.map((service) => ({
      name: service.name,
      state: service.state,
      stateText:
        service.state === "nodata" && service.firstCheckedAt !== null
          ? "No data"
          : stateText(service.state),
      cause: service.cause,
      uptime: statusUptimeText(uptimePercent(service, now)),
      days: statusDays(service, now, STATUS_DAYS),
    })),
    recent: recentDowntime(page.services, now),
  };
}

export type StatusView = ReturnType<typeof statusView>;
