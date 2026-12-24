# 47. The status page (2026-12-23)

The owner's request after 1.4.7: one public status page per workspace, for the people who use its apps, showing the services the workspace's owners and admins pick. It works at Nearzero's own address and on a domain of the workspace's own, with HTTPS.

## 47.1 What visitors see

A page of its own, in Nearzero's look, light or dark as the visitor's device prefers. It uses no cookies and loads nothing from other sites. In order:
- **Title**: the page's title (the workspace's name to start with), with "Status" under it.
- **Overall line**: "All services are up", "1 service is down" or "N services are down", "No data for 1 service" or "No data for N services" when none is down and some can't be told, or "No data yet" before the first checks.
- **Each service**, in the order chosen:
  - its name (the label given, or the service's name);
  - "Up", "Down" or "No data yet";
  - "99.98% up over the last 90 days" (two decimals, never rounded up to 100% while there was downtime). Minutes with no data count neither as up nor as down, also inside a downtime;
  - one bar per day for 90 days. Green has no downtime, amber was down less than an hour in all, red an hour or more, grey has no data. Hovering or focusing a bar says "Dec 21: no downtime", "Dec 21: down 12 minutes" or "Dec 21: no data".
- **Recent downtime**, the last 14 days, newest first:
  - "Website was down for 12 minutes", with "Dec 21, 14:02 to 14:14" and the cause ("Answered 502", "No answer in 10 seconds", "Its container isn't running");
  - one still going: "Website has been down since 14:02";
  - none: "No downtime in the last 14 days."
- **Footer**: "Checked every minute. Last checked 20 seconds ago." and "Powered by Nearzero" (linking to nearzero.dev).
- Times are in the visitor's own time zone. The page updates itself every minute without reloading.
- On phones it is one column, with 30 bars for the last 30 days, and the uptime still over 90.
- A page that isn't published, or an address that names none, answers Nearzero's plain 404.

## 47.2 Its addresses

- **Nearzero's own address:** `https://<console address>/status/<address name>`. The address name starts as the workspace's (for example `acme`). It can be changed: 3 to 40 lowercase letters, digits and hyphens, unique on the install.
- **A domain of the workspace's own**, like `status.acme.com`:
  - It points at the Nearzero host with an A record. The page shows the record, the check of it and the certificate, as the console's own domain does (45.3): "Waiting for DNS", "Getting a certificate", then "Ready".
  - HTTPS comes from Let's Encrypt and renews by itself.
  - On that domain only the page, its data and its files answer; every other path is a 404, so nothing else of Nearzero shows there.
  - A domain already used by an app, another status page or the console is refused, in the words 10 uses for a duplicate hostname.
  - **Remove** takes the domain off. The page stays at Nearzero's address.
  - Deleting the workspace takes its domain off too, so the hostname is free again.
- Both serve the same page: `/status/<name>` and `/status/<name>.json` at Nearzero's address, `/` and `/status.json` on the own domain. The JSON is what the page shows, for other tools.

## 47.3 Setting it up

**Settings → Status page** (moved from the main menu on 2026-12-24, with an overview card on top: [48](48-model-providers-and-console-polish.md) 48.3), for the workspace's owners and admins.
- **Heading** "Status page" with **Open status page** (a new tab) once it is published.
- **The page group:**
  - Switch **Publish the status page**, with "Anyone with its address can see it. It shows only the services below, their status and their downtime."
  - **Title**, required, up to 60 characters.
  - **Address**: the console's address and `/status/` before the address name, with Copy.
  - **Save**. Toast "Status page saved". Publishing and unpublishing say "Status page published" and "Status page unpublished".
- **Your own domain:** a hostname field and **Save and request HTTPS**. Then the record to add (Type, Name, Value, each with Copy), the state with "Check again", and **Remove**, which asks first.
- **Services:**
  - Each row shows the name, its project and environment, what is checked ("Checks https://shop.acme.com" or "Checks that its containers run"), its status now and its uptime over 90 days.
  - A **Label** field, empty for the service's own name.
  - Up and down buttons to reorder, and **Remove**.
  - **Add services** opens a list of the workspace's apps, databases and Compose services, grouped by project and environment, with search. Previews aren't offered.
  - Changes save at once, with a toast. A label saves when the field is left; the page redrawing itself under someone typing isn't leaving it, and saves nothing. Quick changes one after another all count, and what is typed elsewhere on the page and not saved stays.
  - When someone else changed the list since the page was opened, nothing is saved and the list shows as it is now: "The services on the status page changed since this page was opened. Here they are now: make your change again."
  - No services yet: "No services on the status page yet / Add the services your users rely on. Nearzero checks each one every minute."
- A service on the page is checked from the moment it is added, published or not, so the page has history when it goes live.
- Removing a service from the page drops its history there. Deleting a service removes it from the page.

## 47.4 Checks

Every minute, for each service on a status page:
- **A service with an address** (an app's hostname, or a Compose service's): Nearzero asks its first address that has HTTPS (or its first address, when none does yet).
  - `GET https://<hostname><path>`, waiting at most 10 seconds and not following redirects.
  - User agent `Nearzero-Status/<version> (+https://nearzero.dev; <mark>)`. The mark is made from the install's secret and the hostname, so nobody can hide their own requests from Analytics by sending the same words.
  - **Up:** any answer below 500.
  - **Down:** a 5xx answer ("Answered 502"), no answer in 10 seconds ("No answer in 10 seconds"), a refused connection ("Connection refused"), a certificate that fails ("Its certificate isn't valid") or a name that doesn't resolve ("Its address doesn't resolve").
- **A service without an address** (databases, workers): what its server's runner last reported.
  - **Up:** its live containers all run and none is unhealthy.
  - **Down:** "Its container isn't running" or "Its container is unhealthy". A Compose stack is down when any of its containers stopped with an error; one that ran to its end (a migration) is done.
- **No data:**
  - a service no deploy of which has succeeded yet: its first deploy still running, or failed, isn't downtime;
  - a server whose runner isn't connected;
  - a minute in which every address check failed before getting any answer, when those addresses are on two or more servers. Nearzero then assumes its own connection failed, not every app at once. When they are all on one server, that server is down, and so are they.
- **Downtime starts on the second down check in a row**, from the first one's time, so a single slow answer isn't downtime. Two down checks with no data, or missed minutes, between them aren't in a row. It ends at the first up check.
- **Downtime is kept for 90 days.** Status checks never show in Analytics or the request log.
- **Notification:** a new event, **Service down or back up**:
  - "<service> is down: <cause>" when downtime starts;
  - "<service> is back up after 12 minutes" when it ends.
  
  Each message has the project and environment, and the status page's address when it is published.

## 47.5 API and audit

- **Signed in, owners and admins:**
  - `GET /status-page`: the page, its own domain's state and its services with their status;
  - `PUT /status-page`: title, address name, published;
  - `PUT /status-page/domain` and `DELETE /status-page/domain`;
  - `POST /status-page/domain/check`;
  - `PUT /status-page/services`, the full ordered list `[{ serviceId, label }]`, with the ids the page was opened with (`known`): a list that changed since is a 409.
- **Public, no sign-in:** `GET /public/status/:name` and `GET /public/status-by-host/:host`. Both answer only for a published page.
- **Audit:** `status-page.changed`, `status-page.domain-changed` and `status-page.services-changed`.
- **Rights:** a new action `status-page.manage`, for owners and admins. Members don't see the menu item, and the API answers them with the standard refusal.

**Acceptance (47)**
- **Control:**
  - Address names are checked, and a name used by another workspace is refused.
  - An unpublished page is a 404 to the public.
  - An address check, against a local server, records up, a 5xx as down, a timeout as down.
  - Two downs in a row start downtime from the first; one up ends it.
  - A minute where every address check fails without an answer records no data.
  - The runner's report decides services without an address.
  - Uptime and the day bars come out right across midnight and before the first check.
  - Notifications are sent once per start and end.
  - The status check's requests are left out of Analytics, and a request that only copies its user agent isn't.
  - A list changed by someone else in the meantime is refused.
  - Members are refused, and the domain refuses a hostname already in use.
- **Browser:**
  - Owners see the menu item and set the page up: publish, title, address, add services, label, reorder, remove.
  - The public page shows the services with their bars, in light and dark, at 1440px and 375px.
  - The own domain's paths other than the page are 404s.
