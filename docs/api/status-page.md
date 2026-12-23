# Status page API (spec 47)

One public status page per workspace: its settings for the workspace's owners and admins, and the published page for anyone, at Nearzero's address (`/status/<name>`) or the workspace's own domain. Rules and words are in `packages/shared/src/status-page-rules.ts`; the checks are in `apps/control/src/status-page/checks.ts`.

Conventions (errors, JSON bodies, the session cookie, `Cache-Control: no-store`) are those of [`identity.md`](identity.md).

**Who may do what.** The settings need `status-page.manage`, which owners and admins hold and members never do (spec 22.3). Members get the standard refusal (403) and don't see the menu item (`GET /workspace` → `can.statusPage`). The public endpoints need no sign-in and answer only for a published page.

## Settings

| Endpoint | Request | Response |
| --- | --- | --- |
| `GET /status-page` | | `StatusPageView` (below). The first call makes the page: the workspace's name as its title, its slug as the address name (`-2`, `-3`… when taken), unpublished. |
| `PUT /status-page` | `{ title?, slug?, published? }` | `StatusPageView` with `message`: "Status page saved", "Status page published" or "Status page unpublished". Field errors: `title` ("Enter a title for the status page.", "Keep the title to 60 characters."), `slug` (3 to 40 lowercase letters, digits and hyphens; "Another status page already uses the address name <name>. Pick another."). Audited `status-page.changed`. |
| `PUT /status-page/services` | `{ services: [{ serviceId, label }], known? }`, the full list in order; `known` is the ids the page had when it was read, in any order | `StatusPageView`. 409 "The services on the status page changed since this page was opened. Here they are now: make your change again." when `known` isn't what it has now; without `known` the list is written as it is. Services not in the list leave the page with their history. At most 50; a label at most 60 characters (empty is the service's own name); previews and other workspaces' services are refused. Audited `status-page.services-changed` with `services`, `added`, `removed`. |
| `PUT /status-page/domain` | `{ hostname }` | `StatusPageView` with `message`. Writes the route `status-page-<workspace id>` on the Nearzero host, to the console, with a Let's Encrypt certificate and no access log. Refused (409, field `hostname`) for the console's own hostnames and for a hostname an app or another status page uses. Audited `status-page.domain-changed`. |
| `DELETE /status-page/domain` | | `StatusPageView` with `message`; removes the route. 409 when there is no domain. Audited `status-page.domain-changed` with `hostname: null`. |
| `POST /status-page/domain/check` | | `StatusPageView`, with DNS asked again now. |

```ts
interface StatusPageView {
  page: {
    title: string;
    slug: string;
    published: boolean;
    url: string | null;       // Nearzero's address for it; null without a console address
    base: string | null;      // the part before the address name
    openUrl: string | null;   // the own domain once it has HTTPS, else url
  };
  domain: {
    hostname: string;
    state: "ready" | "dns" | "https_pending";
    label: string;            // "Ready", "Waiting for DNS", "Getting a certificate"
    message: string | null;   // what DNS answered, when it's wrong
    record: { type: "A"; name: string; value: string | null };
    certificateExpires: string | null;
    checkedAt: string | null;
    note: string;
  } | null;
  services: {
    serviceId: string;
    name: string;
    label: string | null;
    kind: string;
    kindLabel: string;
    projectName: string;
    environmentName: string;
    checks: string;           // "Checks https://shop.example.com", "Checks that its containers run"
    state: "up" | "down" | "nodata";
    stateText: string;
    cause: string | null;     // while down
    uptime: number | null;    // percent over 90 days, rounded down to 2 decimals
    uptimeText: string;
    lastCheckedAt: string | null;
  }[];
  available: {                // what Add services offers: the rest, previews left out
    serviceId: string;
    name: string;
    kind: string;
    kindLabel: string;
    projectName: string;
    environmentName: string;
  }[];
  portsNote: string;
}
```

## Public

| Endpoint | Response |
| --- | --- |
| `GET /public/status/:name` | `{ page: PublicStatusPage }`; 404 "There's no status page here." when no published page has that name. |
| `GET /public/status-by-host/:host` | `{ page, statusDomain: true }` for a published page's own domain. Otherwise 404 with `statusDomain: true` when the host is a status page's domain (unpublished), `false` when it isn't one. |

```ts
interface PublicStatusPage {
  title: string;
  slug: string;
  checkedAt: number | null;   // the newest check, ms
  url: string | null;
  services: {
    name: string;             // the label, or the service's name
    state: "up" | "down" | "nodata";
    cause: string | null;
    firstCheckedAt: number | null;
    downtimes: { from: number; to: number | null; cause: string }[];   // last 90 days
    gaps: { from: number; to: number | null }[];                        // minutes with no data
  }[];
}
```

Nothing else of the workspace is in it: no ids, projects, environments or addresses.

The console serves the page (`apps/console/src/pages/status/`): `/status/<name>` and `/status/<name>.json` at its own address; on a status page's own domain (the middleware asks `status-by-host` and remembers the answer for 30 seconds) only `/`, `/status.json`, `/_astro/*` and the icons answer, and every other path, the API included, is a plain 404. The page sets no cookies and loads nothing from other sites.

## Checks (spec 47.4)

The scheduler job `status.checks` runs every minute (one chain, ensured at start like the others) and checks every service on a status page, published or not:

- **With an address** (the service's first hostname with a valid certificate, else its first): `GET https://<host><path>`, 10 seconds at most, redirects not followed, user agent `Nearzero-Status/<version> (+https://nearzero.dev; <mark>)` (`status-page/mark.ts`: made from the install's secret and the hostname), 16 at a time. Below 500 is up; 5xx ("Answered 502"), a timeout, a refused connection, a bad certificate or a name that doesn't resolve is down.
- **Without one:** the runner's last report of the service's containers (label `dev.nearzero.service`): all running and none unhealthy is up; none running, one restarting ("Its container isn't running") or one unhealthy is down, and for a Compose stack one that stopped with an error. A runner that isn't connected is no data.
- **No data:** a service no deploy of which has succeeded yet; and a minute in which every address check went unanswered while those addresses are on two or more servers (Nearzero's own connection is assumed down).
- Downtime (`status_downtime`) starts on the second down in a row (no data or missed minutes between them start the count again), from the first one's time, and ends at the first up. Minutes no check ran (the control plane was down for more than 3 minutes) and no-data minutes after the first check are gaps (`status_gap`). Both are kept 91 days.
- Each start and end writes the notification event `service.downtime` to `notification_outbox`, dedupe key `downtime:<id>:<down|up>`, payload `{ service: { id, name, kind }, project, environment, state, cause, startedAt, endedAt?, durationMs?, statusPageUrl? }`. Who gets it follows the service, as for deploys.
- Requests with the status user agent and their host's mark are left out of Analytics and the request log (`ownStatusCheck`).

## Tests

`apps/control/test/status-page.test.ts`: the rules (names, uptime, day bars across midnight, Analytics), a probe against a local server, the runner's report, the settings and members' refusal, the public page by name and by domain, another workspace's name and domain refused, the domain's route and its removal (also when the workspace is deleted), downtime from two downs and its notifications, and no data from two servers. `apps/console/e2e/status-page.e2e.ts`: the settings in the browser and the public page in Light and Dark at 1440 and 375px.
