/**
 * The status page (spec 47): one public page per workspace showing the services its owners and
 * admins pick, each checked every minute. The words people see, address names, and the sums the
 * page shows (uptime over 90 days, a bar per day, recent downtime), shared by the control plane,
 * the console's settings and the public page's own script, which redraws the days in the
 * visitor's time zone.
 */

/** Address names: 3 to 40 lowercase letters, digits and hyphens (47.2). */
export const STATUS_SLUG = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
export const STATUS_TITLE_MAX = 60;
export const STATUS_LABEL_MAX = 60;
export const STATUS_SERVICES_MAX = 50;
/** How far back the page looks (47.1). */
export const STATUS_DAYS = 90;
export const STATUS_PHONE_DAYS = 30;
export const STATUS_RECENT_DAYS = 14;
export const STATUS_CHECK_EVERY_MS = 60_000;
export const STATUS_CHECK_TIMEOUT_MS = 10_000;
/** Downtime of an hour or more in a day shows red, less amber (47.1). */
export const STATUS_MAJOR_MS = 60 * 60_000;
/** The status check's user agent starts with this. */
export const STATUS_USER_AGENT_PREFIX = "Nearzero-Status/";
export const STATUS_NOTIFICATION_EVENT = "service.downtime";

const DAY_MS = 24 * 60 * 60_000;

export const STATUS_PAGE_TEXT = {
  heading: "Status page",
  open: "Open status page",
  publish: "Publish the status page",
  publishHint:
    "Anyone with its address can see it. It shows only the services you add, their status and their downtime.",
  saved: "Status page saved",
  published: "Status page published",
  unpublished: "Status page unpublished",
  titleRequired: "Enter a title for the status page.",
  titleTooLong: `Keep the title to ${STATUS_TITLE_MAX} characters.`,
  slugInvalid:
    "Use 3 to 40 lowercase letters, digits and hyphens, starting and ending with a letter or digit.",
  slugTaken: (slug: string) =>
    `Another status page already uses the address name ${slug}. Pick another.`,
  labelTooLong: `Keep the label to ${STATUS_LABEL_MAX} characters.`,
  tooMany: `A status page shows up to ${STATUS_SERVICES_MAX} services.`,
  unknownService: "That service isn't in this workspace any more. Reload the page and try again.",
  previewRefused: "Pull request previews can't go on the status page.",
  noServicesTitle: "No services on the status page yet",
  noServicesBody: "Add the services your users rely on. Nearzero checks each one every minute.",
  servicesChanged:
    "The services on the status page changed since this page was opened. Here they are now: make your change again.",
  servicesSaved: "Services saved",
  labelSaved: "Label saved",
  domainSaved: (host: string) =>
    `Saved. Add the record below for ${host}; HTTPS starts once it points here.`,
  domainRemoved: (host: string) =>
    `Removed ${host}. The status page stays at Nearzero's address. If you added a DNS record for it, you can delete it.`,
  domainNone: "The status page has no domain of its own to remove.",
  consoleHost: "That's the console's own address. Use another hostname, like status.example.com.",
  usedByStatusPage: (host: string) =>
    `${host} is a status page's own domain. Pick another hostname.`,
  notFound: "There's no status page here.",
  poweredBy: "Powered by Nearzero",
  subtitle: "Status",
} as const;

export type StatusState = "up" | "down" | "nodata";

/** Why a check found a service down (47.4), in the words the page shows. */
export const STATUS_CAUSES = {
  timeout: "No answer in 10 seconds",
  refused: "Connection refused",
  certificate: "Its certificate isn't valid",
  dns: "Its address doesn't resolve",
  unreachable: "Couldn't connect",
  notRunning: "Its container isn't running",
  unhealthy: "Its container is unhealthy",
} as const;

export function answeredCause(status: number): string {
  return `Answered ${status}`;
}

export interface StatusInterval {
  /** Epoch milliseconds. */
  from: number;
  /** Null while it goes on. */
  to: number | null;
}

export interface StatusDowntime extends StatusInterval {
  cause: string;
}

/** One service as the public page (and its JSON) has it. */
export interface PublicStatusService {
  name: string;
  state: StatusState;
  /** Why it's down now; null otherwise. */
  cause: string | null;
  /** When the first check ran; null before it. */
  firstCheckedAt: number | null;
  /** Downtime over the last 90 days, oldest first. */
  downtimes: StatusDowntime[];
  /** Stretches with no data over the last 90 days, oldest first. */
  gaps: StatusInterval[];
}

export interface PublicStatusPage {
  title: string;
  slug: string;
  /** When the newest check ran; null before any. */
  checkedAt: number | null;
  /** The page's own address: its own domain once that has HTTPS, else Nearzero's. */
  url: string | null;
  services: PublicStatusService[];
}

export function checkStatusSlug(value: string): { ok: true; slug: string } | { ok: false } {
  const slug = value.trim().toLowerCase();
  return STATUS_SLUG.test(slug) && !slug.includes("--") ? { ok: true, slug } : { ok: false };
}

/** A workspace's slug as a status page's first address name, padded or cut to fit. */
export function defaultStatusSlug(workspaceSlug: string): string {
  let slug = workspaceSlug
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40)
    .replace(/-$/, "");
  while (slug.length < 3) slug = `${slug}${slug.length === 0 ? "status" : "-status"}`.slice(0, 40);
  return slug;
}

function overlap(from: number, to: number, interval: StatusInterval, now: number): number {
  const end = Math.min(to, interval.to ?? now);
  const start = Math.max(from, interval.from);
  return end > start ? end - start : 0;
}

/** Time in [from, to) a service was observed: after its first check, outside its gaps. */
export function observedMs(
  service: Pick<PublicStatusService, "firstCheckedAt" | "gaps">,
  from: number,
  to: number,
  now: number,
): number {
  if (service.firstCheckedAt === null) return 0;
  const start = Math.max(from, service.firstCheckedAt);
  const end = Math.min(to, now);
  if (end <= start) return 0;
  const missing = service.gaps.reduce((sum, gap) => sum + overlap(start, end, gap, now), 0);
  return Math.max(0, end - start - missing);
}

/**
 * Downtime within [from, to) that was observed: a service down before and after a stretch nobody
 * checked wasn't seen down during it.
 */
export function downMs(
  service: Pick<PublicStatusService, "downtimes" | "gaps">,
  from: number,
  to: number,
  now: number,
): number {
  const until = Math.min(to, now);
  return service.downtimes.reduce((sum, downtime) => {
    const start = Math.max(from, downtime.from);
    const end = Math.min(until, downtime.to ?? now);
    if (end <= start) return sum;
    const missing = service.gaps.reduce((gone, gap) => gone + overlap(start, end, gap, now), 0);
    return sum + Math.max(0, end - start - missing);
  }, 0);
}

/**
 * Uptime over the last `days` days as a percentage with two decimals, rounded down so a service
 * that was down at all never shows 100% (47.1). Null before the first check.
 */
export function uptimePercent(
  service: Pick<PublicStatusService, "firstCheckedAt" | "gaps" | "downtimes">,
  now: number,
  days = STATUS_DAYS,
): number | null {
  const from = now - days * DAY_MS;
  const observed = observedMs(service, from, now, now);
  if (observed <= 0) return null;
  const down = Math.min(observed, downMs(service, from, now, now));
  return Math.floor(((observed - down) / observed) * 10_000) / 100;
}

export function statusUptimeText(percent: number | null, days = STATUS_DAYS): string {
  return percent === null ? "No data yet" : `${percent.toFixed(2)}% up over the last ${days} days`;
}

/** "12 minutes", "1 hour", "2 hours 5 minutes", "less than a minute". */
export function downtimeWords(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "less than a minute";
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  const minuteText = (count: number) => (count === 1 ? "1 minute" : `${count} minutes`);
  if (hours === 0) return minuteText(rest);
  const hourText = hours === 1 ? "1 hour" : `${hours} hours`;
  return rest === 0 ? hourText : `${hourText} ${minuteText(rest)}`;
}

export type StatusDayTone = "up" | "minor" | "major" | "nodata";

export interface StatusDay {
  /** The day's start, local midnight in the time zone the dates were made in. */
  start: number;
  tone: StatusDayTone;
  downMs: number;
  /** "Dec 21: no downtime", "Dec 21: down 12 minutes", "Dec 21: no data". */
  label: string;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Dec 21" for a local date. */
export function shortDate(at: Date): string {
  return `${MONTHS[at.getMonth()]} ${at.getDate()}`;
}

/**
 * The last `count` days, oldest first, in the time zone this runs in (the visitor's, on the
 * page): each with its downtime and tone. A day nothing was checked is grey.
 */
export function statusDays(
  service: Pick<PublicStatusService, "firstCheckedAt" | "gaps" | "downtimes">,
  now: number,
  count = STATUS_DAYS,
): StatusDay[] {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const days: StatusDay[] = [];
  for (let back = count - 1; back >= 0; back--) {
    const startDate = new Date(today);
    startDate.setDate(today.getDate() - back);
    const endDate = new Date(startDate);
    endDate.setDate(startDate.getDate() + 1);
    const start = startDate.getTime();
    const end = endDate.getTime();
    const observed = observedMs(service, start, end, now);
    const down = downMs(service, start, end, now);
    const name = shortDate(startDate);
    if (observed <= 0 && down <= 0) {
      days.push({ start, tone: "nodata", downMs: 0, label: `${name}: no data` });
      continue;
    }
    const tone: StatusDayTone = down <= 0 ? "up" : down >= STATUS_MAJOR_MS ? "major" : "minor";
    days.push({
      start,
      tone,
      downMs: down,
      label: down <= 0 ? `${name}: no downtime` : `${name}: down ${downtimeWords(down)}`,
    });
  }
  return days;
}

/** "All services are up", "1 service is down", "No data for 2 services", "No data yet" (47.1). */
export function overallText(services: readonly Pick<PublicStatusService, "state">[]): string {
  const down = services.filter((service) => service.state === "down").length;
  if (down === 1) return "1 service is down";
  if (down > 1) return `${down} services are down`;
  const unknown = services.filter((service) => service.state === "nodata").length;
  if (unknown === services.length) return "No data yet";
  if (unknown > 0) return `No data for ${unknown === 1 ? "1 service" : `${unknown} services`}`;
  return "All services are up";
}

export function overallTone(services: readonly Pick<PublicStatusService, "state">[]): StatusState {
  if (services.some((service) => service.state === "down")) return "down";
  return services.length === 0 || services.some((service) => service.state === "nodata")
    ? "nodata"
    : "up";
}

export function stateText(state: StatusState): string {
  return state === "up" ? "Up" : state === "down" ? "Down" : "No data yet";
}

function clock(at: Date): string {
  return `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}

export interface RecentDowntime {
  service: string;
  from: number;
  to: number | null;
  /** "Website was down for 12 minutes", "Website has been down since 14:02". */
  title: string;
  /** "Dec 21, 14:02 to 14:14"; null while it goes on. */
  when: string | null;
  cause: string;
}

/** Downtime that ended or goes on within the last 14 days, newest first, in local time. */
export function recentDowntime(
  services: readonly Pick<PublicStatusService, "name" | "downtimes">[],
  now: number,
  days = STATUS_RECENT_DAYS,
): RecentDowntime[] {
  const since = now - days * DAY_MS;
  const items: RecentDowntime[] = [];
  for (const service of services) {
    for (const downtime of service.downtimes) {
      if (downtime.to !== null && downtime.to < since) continue;
      const from = new Date(downtime.from);
      if (downtime.to === null) {
        const sameDay = new Date(now).toDateString() === from.toDateString();
        items.push({
          service: service.name,
          from: downtime.from,
          to: null,
          title: `${service.name} has been down since ${sameDay ? clock(from) : `${shortDate(from)}, ${clock(from)}`}`,
          when: null,
          cause: downtime.cause,
        });
        continue;
      }
      const to = new Date(downtime.to);
      const sameDay = from.toDateString() === to.toDateString();
      items.push({
        service: service.name,
        from: downtime.from,
        to: downtime.to,
        title: `${service.name} was down for ${downtimeWords(downtime.to - downtime.from)}`,
        when: sameDay
          ? `${shortDate(from)}, ${clock(from)} to ${clock(to)}`
          : `${shortDate(from)}, ${clock(from)} to ${shortDate(to)}, ${clock(to)}`,
        cause: downtime.cause,
      });
    }
  }
  return items.sort((a, b) => b.from - a.from);
}

/** "Checked every minute. Last checked 20 seconds ago." */
export function lastCheckedText(checkedAt: number | null, now: number): string {
  if (checkedAt === null) return "Checked every minute. Not checked yet.";
  const seconds = Math.max(0, Math.round((now - checkedAt) / 1000));
  const ago =
    seconds < 5
      ? "just now"
      : seconds < 60
        ? `${seconds} seconds ago`
        : seconds < 120
          ? "1 minute ago"
          : seconds < 3600
            ? `${Math.floor(seconds / 60)} minutes ago`
            : seconds < 7200
              ? "1 hour ago"
              : `${Math.floor(seconds / 3600)} hours ago`;
  return `Checked every minute. Last checked ${ago}.`;
}

/**
 * The status check's user agent for a host. `mark` is that host's own, made from the install's
 * secret, so Analytics can tell Nearzero's checks from a request that only says it is one (47.4).
 */
export function statusCheckAgent(version: string, mark: string): string {
  return `${STATUS_USER_AGENT_PREFIX}${version} (+https://nearzero.dev; ${mark})`;
}

/** Whether a request's user agent is the status check's, by its host's mark. */
export function isStatusCheckAgent(userAgent: string, mark: string): boolean {
  return userAgent.startsWith(STATUS_USER_AGENT_PREFIX) && userAgent.endsWith(`; ${mark})`);
}
