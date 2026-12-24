# Analytics (M10)

The requests the routers of the Nearzero host and of every server handled, for every workspace on the install. Implements spec 13 (all), 37.1 (every server, below), 32.20 (countries, below), 32.13 (who sees which requests, below), 24 G8 (the sidebar item is hidden for whoever has nothing to see), 23.9 (nothing leaves the install).

## Every server (spec 37.1)

- **Which logs**: the host's router and the router of every server whose setup finished (`server.setup_state = 'ready'`), in `analytics/sources.ts`. A server being set up or removed isn't read. Each log has a row in `request_log_source` (migration 0996, keyed by `"host"` or the server's id): when its router last took the recording setting (`applied_at`) or why it didn't (`apply_error`), where the countries job stopped in it (`country_file_id`, `country_offset`, which were `analytics_setting`'s before) and why its last cleanup didn't run (`cleanup_error`). A server's row goes when the server is deleted.
- **Nothing new on the runner.** Every runner already writes and reads its router's log; the control plane sends each one the same `access-log.*` commands it sends the host's. The log on the server is the buffer: a server whose link was down is read from where Nearzero stopped once it is back.
- **Reading**: each log has its own reader, read in parallel, so one that can't be read doesn't stop the others. Each entry carries its server; a server's entry ids start with the server's id. When nothing could be read, `source.error` is the host's old message (the host alone) or "No server's runner is connected, so the request logs can't be read right now. …"; otherwise `note` names the ones that couldn't be: "web-2 isn't connected, so its newest requests can't be read right now."
- **The setting**: every runner gets it when it connects (`onLogRunnerReady`), every connected runner when it changes (an offline one when it reconnects), and a connected router that never took it (a server whose setup finished while its runner stayed connected) when the page next loads. `settings.applyError` and `settings.lastCleanupError` have one "name: reason" per log with a problem (just the reason with the host alone), and are null for anyone but instance administrators.
- **Cleanup** trims each connected log; an offline one is named in `lastCleanupError` ("Its runner wasn't connected, so it is cleaned up next time.") and tried at the next run. **Delete all** empties every connected log (503 only when none is connected), audits once, and says which kept their requests: "Deleted every recorded request. web-2 isn't connected, so its requests stay until you delete them again."

## Recording (spec 13.1)

- The host's router (Traefik) writes one JSON line per request, unbuffered (`--accesslog.format=json`, `--accesslog.bufferingsize=0`, header fields dropped except `User-Agent` and `Referer`) to `access-log/access.log` in the router folder (`/opt/nearzero/router/access-log/` on the host), mounted into the router at `/var/log/nearzero-router`.
- **On by default.** The setting is one row (`analytics_setting`, migration 0501), which the migration creates turned on: installs that had logging off are turned on once at upgrade, and an administrator who later turns it off keeps it off (the migration never runs again). When the host's runner connects it gets the setting (`access-log.configure`), saves it in its state folder, and recreates the router only when its fingerprint changed (the old router stays until the new one runs).
- Turning it on or off answers at once ("Request logging is off. The router restarts in the background."); the console's confirm says "The router restarts to apply this, so sites can be unreachable for a few seconds."
- **Cleanup schedule**: a cron in the host's time zone, default daily at midnight (`0 0 * * *`); each run (`analytics.cleanup`) keeps the newest 10,000 requests (`access-log.trim`).
- **Delete all request logs** empties the file (`access-log.clear`) and is audited (`analytics.request-logs-deleted`).
- **Reading**: the control plane reads each file through its runner in whole-line pieces of at most 2 MB (`access-log.read`), remembering where it stopped, so a page load reads only what is new. A first read starts at most 32 MB before the end; entries older than the last 32 MB are dropped. A replaced or shortened file is read again from its end.

## Countries (spec 32.20)

- **No third party.** Each request's country comes from a table that ships inside Nearzero, at `/app/country-table/countries.bin` in the image (about 2.3 MB; the build refuses more than 8 MB). No address is ever sent anywhere and nothing needs an account or key. `SOURCES.txt` beside it names the files and their dates.
- **The data**: built at release time from the five regional internet registries' public delegation files (AFRINIC, APNIC, ARIN, LACNIC, RIPE NCC, the extended "latest" files), IPv4 and IPv6, by `scripts/country-table/build.ts`. Only allocated or assigned blocks with a country count. The release (`.github/workflows/release.yml`, job "Country table") builds it once and both images carry it; a plain `docker build` builds it in the Dockerfile's `country-table` stage. The table records each file's date (its version line's end date). Sources and terms: `notices/country-table.txt` (for THIRD_PARTY_NOTICES, spec 32.16).
- **Lookups**: a binary search over sorted runs of addresses (IPv4 by address, IPv6 by its first 64 bits). Addresses that are never public clients (private, loopback, link-local, carrier-grade NAT, documentation, multicast, reserved; IPv6 outside 2000::/3 and documentation) are `"private"`; an address in no registered block, or a value that isn't an address, is `"unknown"`. IPv4 carried in IPv6 (`::ffff:a.b.c.d`, `64:ff9b::/96`, 6to4) is looked up as IPv4. A copy of Nearzero without the table (a checkout that hasn't run the builder) looks nothing up: public addresses are `"unknown"`. `NEARZERO_COUNTRY_TABLE` points at another table file.
- **Saved with the request.** The country is worked out when a request is recorded and saved in `request_country` (migration 0981): a 16-byte hash of the request's log line, the request's time and the country, never the address. A newer table never changes a saved country. "Recorded" is when Nearzero first reads the line: the `analytics.countries` job reads every connected server's log every minute from where it stopped in each (`request_log_source.country_file_id`, `country_offset`), and a page load saves any line the job hasn't reached. Requests made before the upgrade (before `analytics_setting.countries_since`) have no country: `null`, shown "—". The newest 200,000 saved countries are kept; a cleanup moves the job's place with the cut; "Delete all request logs" deletes the saved countries too.

## Who sees which requests (spec 32.13)

- **Instance administrators** see every request on the install, and alone change recording, cleanup and "Delete all request logs" (`analytics.manage`; others get 403 "Only Nearzero administrators can turn request logging on or off, change its cleanup or delete request logs.").
- **Everyone else** needs "See Analytics" (`analytics.see`; owners and admins hold it in their workspace, a member when a policy or direct grant gives it; without it 403 "You can't see Analytics: it needs the "See Analytics" permission. Ask an owner or admin of this workspace."). They see only requests to the hostnames of the services they can see in the active workspace: the stats, the chart, "Top hosts", "Top countries", the table and its total count only those. `can.manage` is false, the Settings menu and "Turn on" are not shown, and `source.sizeBytes` (the log's size across the install) is `null`.
- The sidebar item shows when `GET /workspace` says `can.analytics`: an instance administrator, or "See Analytics" and at least one service they see. Opened directly otherwise, the page is the standard no-access page.

## Endpoints

`GET /analytics` as above; `GET`/`PATCH /analytics/settings` and `POST /analytics/delete-all` for instance administrators only.

| Endpoint | Request | Response |
| --- | --- | --- |
| `GET /analytics?range=24h\|3d\|7d\|30d\|custom&from=&to=&q=&status=2xx,4xx&country=DE\|private\|unknown&service=<service id>\|none&services=<service id>,<service id>&environment=<environment id>&project=<project id>&server=<server id>\|host&group=requests\|visits&page=&sort=time-desc\|time-asc` | | below; 400 with `fields.country` "Pick a country from the list." for any other country value, with `fields.service` "Pick a service from the list." for a service value that isn't an id or `none` or a `services` list that isn't up to 200 ids or an `environment` or `project` that isn't an id, and with `fields.server` "Pick a server from the list." for a server value that isn't an id or `host` |
| `GET /analytics/settings` | | `{ settings }` |
| `PATCH /analytics/settings` | `{ enabled?, cleanupCron? }` | `{ settings, message }` |
| `POST /analytics/delete-all` | | `{ message: "Deleted every recorded request" }`, naming the servers that kept theirs; 503 when no runner is connected |

```ts
{
  readAt,                                           // when the log was read for this answer: "Last refreshed"
  recording: { enabled, message: "Recording requests" | "Request logging is off", runnerOnline /* any log could be read */ },
  settings: { enabled, cleanupCron, cleanupText, timeZone, nextCleanupAt, lastCleanupAt, lastCleanupError, appliedAt, applyError },
  window: { range, from, to },
  stats: { requests, errors, errorRate /* 0–1 */, clientErrors /* 4xx */, serverErrors /* 5xx */, medianMs, p95Ms },
  chart: { bucketMs, label /* "Requests per hour" | "Requests per 4 hours" | "Requests per day" … */, buckets: { start, requests, errors }[] },
  hosts: { host, requests, errors }[],    // top 5
  countries: { country, requests, errors }[],       // "Top countries": top 5; records without a country left out
  countryChoices: { country, requests, errors }[],  // every country in the range under the other filters (what the filter offers)
  serviceChoices: { value /* service id | "none" */, service: Service | null, requests, errors }[], // every service in the range under the other filters, busiest first
  selectedService: Service | null,                  // the service filtered by, even with no requests in the range
  serverChoices: { value /* server id | "host" */, server: Server, requests, errors }[], // every server in the range under the other filters, busiest first
  selectedServer: Server | null,                    // the server filtered by
  countryTable: { available, builtAt, sources: { registry, name, date /* YYYY-MM-DD */ }[] },
  table: { entries: Entry[], group /* "requests" | "visits" */, visits? /* with group=visits */: Visit[], page, pages, pageSize: 25, total, rangeText /* "1–25 of N" */, sort },
  source: { sizeBytes, limited /* the 32 MB limit cut older requests */, error },
  note,                                             // the servers that couldn't be read; "" when none
}
```

`Entry` is `{ id, at, method, host, path, status, durationMs, client, country /* "DE" | "private" | "unknown" | null */, service: Service | null /* null: no route matched */, server: Server, fields }`.

`Visit` (spec 37.4) is `{ id /* its first request's */, client, userAgent, country, first, last, requests, clientErrors, serverErrors, entries: Entry[] /* its newest 50, newest first */ }`. With `group=visits` the table pages through visits, newest first (`sort=time-asc`: oldest first), `entries` is empty, and `total`, `pages` and `rangeText` count visits; everything else still counts requests.

`Server` is `{ id /* server id | "host" */, name }`: "Nearzero host" for the host, and "Another server" for a server someone who isn't an instance administrator may not see.

`Service` is `{ id, name, project, environment, projectId, environmentId }`. Project and environment ids come only for services in the current workspace, so the console links only to pages that exist there. A service that no longer exists is named "Removed service". For someone who isn't an instance administrator, a service they can't see is "Another service", with no project or environment.

- **Filters**: the range (custom `from`/`to` are ISO times), `q` matches host and path together ("app.example.com/api"), `status` is any of 2xx, 3xx, 4xx, 5xx, `country` is one two-letter code (either case), `private` or `unknown`, `service` is one service's id (either case) or `none` for requests that reached no service, and `services` is several services' ids separated by commas, for the requests that reached any of them, `environment` is one environment of this workspace (a project's Logs) and `project` one project, for the requests that reached any service in it the person can see; one that isn't here matches nothing. Requests to a server's IP address that no route matched never count. Every figure on the page follows the filters, except `countryChoices`, which leaves out the country filter, and `serviceChoices`, which leaves out the service filter.
- **Which service** (spec 32.33): the runner names a service's routes `nz-s-<service id>-<hash>` (routers add `-https`, `-http` and the like), and Traefik logs the router and service names with each request. A request's service is read from `ServiceName`, else `RouterName` (an HTTP-to-HTTPS redirect has only the router). With neither, no route of a service matched: the router answered the request itself, usually a 404 to a bare IP address or an unknown hostname. That is "No service" on the page. The table's Service column (in place of Duration, which stays in the request's detail and in the median and 95th percentile) links to the service's page. The page has a Refresh button that reads the log again in place, keeping the filters, and "Last refreshed HH:MM:SS", which adds "· N min ago" in the browser's clock once a minute has passed.
- **Countries on the page**: a Country column (flag and name, the code on hover; "Private", "Unknown", or "—" for requests from before countries were saved), a country filter, and a "Top countries" card beside Busiest hosts with requests and errors per country and the note "Countries come from where each address block is registered, so VPNs, cloud networks and some mobile networks may show another country." Names come from the runtime's own `Intl.DisplayNames`, flags from Unicode regional indicator letters (`packages/shared/src/countries.ts`).
- **Stats**: errors are 4xx plus 5xx; the median and the 95th percentile interpolate between the nearest ranks (the median of 1, 2, 3, 4 ms is 2.5 ms).
- **Chart**: the smallest bucket of 1, 2, 3, 4, 6, 8, 12 hours, 1, 2, 3, 7, 14 or 30 days that gives at most 200 buckets, aligned in UTC, zero-filled.
- The pure rules (parsing Traefik's lines, the quantiles, the buckets, the summary) are `packages/shared/src/analytics-rules.ts`.

## Runner commands (`packages/shared/src/runner-access-log.ts`)

| Kind | Params | Answer |
| --- | --- | --- |
| `access-log.configure` | `{ enabled }` | `{ enabled, changed }`; the router is recreated in the background |
| `access-log.status` | | `{ enabled, applied, exists, sizeBytes }` |
| `access-log.read` | `{ fromOffset: number \| null, maxBytes ≤ 2 MB, tailBytes ≤ 32 MB }` | `{ exists, size, fileId, start, end, data (base64, whole lines) }` |
| `access-log.trim` | `{ keepLines }` (10,000) | `{ kept, removedBytes }` |
| `access-log.clear` | | `{ cleared: true }` |

## Code map

`apps/control/src/analytics/`: `tables.ts`, `reader.ts` (the incremental reader), `countries.ts` (the table, saving countries, the recorder job), `area.ts` (page, settings, delete all, cleanup job, host-runner hook), `routes.ts`. Migrations 0501 and 0981. Country table: `packages/shared/src/country-table.ts` (reading the registries' files, building runs, the binary file, lookups), `scripts/country-table/build.ts`. `runner/src/access-log/`: `runtime.ts`, `file.ts`, `handlers.ts`; the router's flags in `runner/src/router/router.ts`. Console: `src/pages/[workspace]/dashboard/analytics/index.astro`, `src/components/analytics/AnalyticsDialogs.astro`, `src/client/analytics.ts`, `src/lib/line-chart.ts`, `src/client/charts.ts` (the crosshair, pointer and arrow keys). Tests: `packages/shared/test/analytics.test.ts`, `packages/shared/test/country-table.test.ts` (fixture registry files, no network), `apps/control/test/analytics-countries.test.ts`, `apps/control/test/analytics-services.test.ts`, `apps/console/e2e/countries.e2e.ts`, `runner/test/tasks.test.ts` (the file), `apps/console/e2e/m10.e2e.ts`, `e2e/m10/m10.e2e.ts` (100 real requests through Traefik).
