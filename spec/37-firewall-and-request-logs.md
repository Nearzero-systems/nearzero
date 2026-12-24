# 37. Request logs on every server, and a Firewall that works (2026-12-14)

The owner's request after 1.4.1: the Firewall pages (Infrastructure → Firewall) should work, first for the Nearzero host and then for every other server, with their counts from the request logs. Analytics and project Logs should count requests to apps on every server, not only the host.

It ships in three steps, in this order. Each step is released on its own, and until a step is released the website and the docs don't claim it.

1. **Request logs on every server** (37.1). Analytics, project Logs and the Firewall's counts read every server's router.
2. **Rules that save and publish** (37.2). The Firewall pages keep their rules in Nearzero: Save keeps a draft, Publish sends it to the server.
3. **The router applies the rules** (37.3). Each server's runner turns the published rules into its router's configuration.

## 37.1 Request logs on every server

This replaces how 33.4 planned it: there, each runner sent its requests to Nearzero in batches. Instead, Nearzero reads every server's request log the way it already reads the host's (13.1). The runner already writes the log on every server and reads it in pieces when asked, so the runner doesn't change. The log file on the server is the buffer 33.4 asked for, so a server whose link was down is read from where Nearzero stopped once it is back, and nothing is lost unless a cleanup ran past it.

**Which servers.** The Nearzero host and every server whose setup finished (Ready). A server being set up or removed is skipped.

**One switch.** Turning request logging on or off applies to the host and every server. A server that is offline, or added later, gets the setting when its runner connects. Each router restarts in the background to take it (13.1). When a router hasn't taken the setting, the Settings popover says which server and why.

**After the upgrade.** Recording is on by default (13.1), so each server's router is recreated once, in the background, when its runner first connects to the new version, the same as when an administrator turns recording on. The old router keeps answering until the new one runs.

**Reading.**
- Each server's log is read on its own, in pieces from where the last read stopped, at most the last 32 MB of each (13.1). Pages opened together share one read.
- A server that is offline isn't read. The requests already read from it stay on the page, and a note at the top of the page names it: "web-2 isn't connected, so its newest requests can't be read right now." Someone who isn't an instance administrator sees only the names of servers they were given in it.
- When the host's runner is away, the page still shows the other servers' requests, with the same kind of note.
- Countries are worked out when a request is read, as before (32.20). The recorder that reads every minute reads every server.

**What the pages show.**
- **Analytics** counts every server's requests in its stats, chart, busiest hosts, countries and table.
- The Filters panel gains **Server** (All servers, then each server with requests in the range, the busiest first), shown when requests came from more than one server.
- Each request names its server in the row's ⓘ (21.14), and the request drawer names it under Routing. (The table first had a Server column for this; 21.14 moved it into the ⓘ.)
- A member sees only the requests to their own services, from any server (32.13). A server they weren't given reads "Another server".
- **Project Logs** count the project's requests on every server.
- "Requests to apps on other servers are not counted yet." is gone. The empty table says "Requests to your apps show here as they arrive."

**Cleanup and Delete all.**
- The cleanup schedule trims every server's log to its newest 10,000 requests. A server that is offline is skipped and tried at the next run. The Settings popover names it.
- "Delete all request logs" empties every connected server's log, and is audited once. A server that is offline keeps its requests until it is back and they are deleted again or cleaned up. The toast says so: "Deleted every recorded request. web-2 isn't connected, so its requests stay until you delete them again."

**Acceptance**
- A request to an app on a server shows in Analytics, in its project's Logs and in the Server filter within a few seconds of opening the page, with its country.
- A server whose link was down for an hour shows that hour's requests once it is back.
- Turning request logging off turns it off on every connected server, and on an offline server when it reconnects.
- A member sees only their services' requests, from any server, and the names only of servers they were given.
- With the host's runner stopped, Analytics still shows the other servers' requests and a note about the host.

## 37.2 Rules that save and publish

The Firewall pages exist (Infrastructure → Firewall: Overview, Rules, Addresses, Settings), drawn from today's state: the built in "Requests to the IP address" rule (35.1) on, the others present and off, no counts. This step keeps the rules in Nearzero.

- **Each server has its own firewall**, the host included. The **Server** dropdown in the title row, beside Strict mode, picks it, however many servers there are (owner's decision, 2026-12-14: a dropdown, not a segmented row, and in the title row, not a row of its own; 21.15). On narrow screens the word "Server" is left out and the dropdown names the server. Who may change a server's firewall: whoever may add and remove servers on it (32.11). Whoever may see the server sees its firewall.
- **Save** keeps a draft. Drafts are the server's, not the person's: two people editing one server's rules see each other's saved draft.
- **Publish** sends the draft to the server (37.3) and becomes what the server runs. The page shows "Published 3 minutes ago by Dana" and, until the runner has applied it, "Applying…". Publishing is audited with what changed.
- **Discard** drops the draft.
- **Blocked and allowed addresses** (the Addresses page) and the Settings take effect on Publish too. **Strict mode** doesn't wait for Publish: turning it on or off applies at once, since it is for while something floods the server (owner's decision, 2026-12-15; built in 1.4.3). It turns itself off at the time it shows, in the runner, even while the control plane is away. **Block now** on an address in the Overview, which would publish that one change at once, waits for the counts.
- **Changes are checked.** Every save is sent with the revision the page started from; if someone else saved or published meanwhile, it is refused with "Someone else changed this firewall meanwhile. Reload the page to see their changes." What the router can't do is refused as well: the built in rule switched off, Blocked countries switched on, an allow list with no domains or no addresses, scanner paths with spaces or quotes, a proxy with no address ranges.
- **Who sees what** (32.23a): someone who may see the server but not manage it reads its firewall with only the domains of apps they may see, and Settings → Router files leaves `nearzero-firewall.yml` out for them, as it names every app's domains.
- **Counts** come from the request logs (37.1): requests that reached the server, requests each rule stopped in the last 24 hours, the addresses and paths stopped most. "Test on the last 24 hours" counts what a draft rule would have stopped, before it is published. Without request logs the counts read "Counts appear once request logs are on for this server." Until the firewall counts anything (it doesn't yet), every count reads "The firewall doesn't count requests yet. Counts will come from this server's request logs.", whether or not the logs are on, since the page can't tell and the switch isn't what's missing.

## 37.3 The router applies the rules

The runner turns the published rules into a file in its router's folder, `nearzero-firewall.yml`, next to `nearzero-ip-block.yml` (35.1). Like the others it is put back if someone changes it, and Settings → Router files shows it read only.

How each rule works in the router (Traefik), confirmed on the pinned version (v3.7.18) before it shipped in 1.4.3, as 35.1 was:
- **Blocked addresses**: a router at the highest priority matching the addresses (`ClientIP`) on apps' domains, minus the allowed ones, refusing with 403 as 35.1 does. On by default: an empty list blocks nothing. Traefik v3.7 has no deny list middleware, so behind a proxy the blocked addresses become an allow list of every other address (plus the allowed ones), read from the header.
- **Allow only some addresses**: an allow list on the domains it covers; everyone else gets 403 or 404, as the rule says.
- **Scanner paths**: a router at high priority matching the paths on the domains it covers, answering 404.
- **Rate limit** and **Requests at once**: Traefik's rate limit and in flight limits, per address, on the domains they cover. Each of the app's routers counts on its own, as Traefik keeps a middleware per router. Requests at once is told to count by address (`ipStrategy.depth: 0`); left alone Traefik counts it by host.
- **Strict mode**: a rate limit and an in flight limit on every app domain, until the time it ends.
- **Allowed addresses** skip blocked addresses, the limits and strict mode. An allow list and scanner paths still apply to them.
- **Blocked countries**: the country table (32.20) turned into address ranges for the countries picked. Kept off ("Not available yet") until the size of those lists is measured on the router.
- **Where the address comes from** (Settings): the connection, or the last address a proxy adds to `X-Forwarded-For` (Cloudflare's published ranges, both IPv4 and IPv6, or the ranges listed for another proxy). The router believes the header only from those ranges (`forwardedHeaders.trustedIPs`, which needs a router restart: the runner restarts it, believing the new ranges before their rules arrive and dropping the old ones after). Rules behind a proxy count the visitor by the rightmost address that isn't the proxy's. Allowed addresses behind a proxy are matched in the header by pattern: IPv4 addresses and ranges, and single IPv6 addresses. An allowed IPv6 range behind a proxy still skips blocked addresses but not the limits.

How the file is made: the rules that change a request's handling (allow lists, limits, strict mode) are copies of the apps' own routers for the domains they cover, with the same rule, service and certificate, carrying the rule's middlewares. Each copy's priority is its own app router's (Traefik gives a router its rule's length) plus 1 to 4, so the apps' routers keep their order and a router someone wrote in Settings → Router files that came before the app's still does. Traefik ranks by whole numbers, so a person's router whose rule is at most 4 characters longer than the app's can tie with the copy: such a router should set its own `priority`. The route files themselves are never changed. Blocked addresses and scanner paths are routers of their own above those copies. With nothing on, the file has comments only: Traefik refuses an empty `http` section and would then drop every route in the folder. The runner keeps the published firewall in its state folder, so a restarted runner writes the same file, and writes it only once it has the routes again.

**Visitors over IPv6.** The router's network has no IPv6, so Docker hands the router a request that came in over IPv6 from the network's gateway address, through its proxy. Every such visitor then looks like that one address. The runner leaves the gateway out of the limits (as an allowed address), so IPv6 visitors aren't all counted as one; blocked IPv6 addresses don't apply to them and an allow list refuses them. For the Firewall to see every visitor, a domain needs only an IPv4 record (A, no AAAA).

**Publishing.** Publish answers once the runner applied the rules, except when where addresses come from changed: the router restarts then, and on the Nearzero host it carries the Publish request itself, so the answer doesn't wait and the page waits for Nearzero to answer again. A runner that hasn't had its routes from the control plane since it started keeps the rules and writes them when they arrive, and says so; a restart that fails leaves the router and the saved rules as they were and says why.

Rules apply to apps' domains only. The console's own route is never filtered, so a mistake can't lock the owner out of Nearzero.

## 37.4 Visits in a project's Logs

A busy page loads its scripts, styles, pictures and API calls at once, so one person opening it fills the request log with rows that all say the same thing. A project's Logs shows each visit as one row instead (owner's request, 2026-12-22).

(Since 1.4.9 Analytics lists visits the same way, and times in the list have no seconds: [51](51-visits-one-width-and-own-roles.md) 51.1.)

**A visit** is the requests from one visitor with no more than 30 minutes between one and the next. A visitor is one address (the client the router logged) with one browser (the request's User-Agent): someone's phone and laptop behind the same address are two visitors, and a visitor who comes back after 30 quiet minutes starts a new visit. A visit spans the project's services, so a page and the API it calls are one visit. Requests logged in the same millisecond keep their order in the log.

**The row** shows the visit's newest request: its time, status, service, method, host and path, the country (the newest one known) and how long it took. A visit of more than one request has a chevron in the gap before the method, so its method lines up with every other row's, and "N requests" in an outlined pill right after the path. A visit of one request is an ordinary request row: clicking it opens the request's detail.

**Opening a visit** (a click, or Enter or Space on the focused row) turns its row into the visit's header, so the newest request is never listed twice:
- the header, on a quieter ground: "HH:MM to HH:MM" (one time when both are the same minute), and with the chevron turned down the address, the browser and system ("Chrome on macOS", "Safari on iPhone"; a crawler's name, such as Googlebot; a tool's, such as curl), "N requests", and "N server errors" in red when there are any. A visit lists its newest 50 and says "Showing the newest 50" when it has more. A click, Enter or Space on the header shuts the visit, and focus moves between the row and the header;
- under it, its requests, newest first, drawn and lined up as every other row, each opening its detail as any request row does.

A blue bar down the left joins the header to its requests. The requests fade in as anything shown in place does (21.7); the row and the header swap at once. Refresh keeps the visits that stand open open.

**The page.** Visits are newest first, by their newest request, 25 a page, and the footer counts visits ("1–4 of 4 visits"). The summary, the chart and the filters still count requests. The project's services are read in one request, so the median and 95th percentile are the whole project's. Analytics' Requests view is the same list.

**API.** `GET /analytics` takes `project`, a project's id, `environment`, an environment's id, for the requests that reached any of its services however many it has, `services`, several service ids separated by commas (at most 200), and `group=visits`, which pages through visits instead of requests: `table.visits` lists them, `table.entries` is empty, and `total`, `pages` and `rangeText` count visits. `sort=time-asc` puts the oldest visit first.

**Acceptance**
- Ten requests (six from one browser across two services 45 minutes ago, a curl request, the same address on an iPhone, and the first browser again a minute ago) show as four rows: the returning browser's two requests, the iPhone's, curl's, and the six.
- Opening the six shows a header with the time span, the address, "Chrome on macOS", "6 requests" and "1 server error", then all six once each, newest first, their methods lined up with the other rows'; each opens its detail; the header shuts it again by click, Enter and Space.
- At 375, 768 and 1440px in Light, Dark and Dusk, an opened visit stays inside the table and nothing scrolls sideways.
