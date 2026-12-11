# 35. Requests to the IP address, a friendlier chat, the Analytics filters (2026-12-12)

The owner's requests after 1.3.0:
- Bots scan the server's IP address all day. Nearzero refuses every request made to the address instead of a domain, and keeps them out of Analytics. Domains keep working as before.
- The Agent's chat should feel friendly and easy to read, taking ideas from today's best AI chat apps (their layout and rhythm, not their colours).
- The Analytics filters should be tidier.

## 35.1 Requests to a server's IP address

Every runner keeps a file in its router's folder, `nearzero-ip-block.yml`, next to `nearzero-middlewares.yml`. Like the routes, it is written when the router's folder is prepared and put back if someone changes it. Settings → Router files shows it read-only (its name starts with `nearzero-`).

What the file holds:
- Two routers, one on HTTP (`web`) and one on HTTPS (`websecure`). Their rule is `HostRegexp` for a Host that is an IP address:
  - four numbers for IPv4;
  - for IPv6, anything with a colon, with or without brackets and a zone.
  - The router compares the Host without its port, and a hostname never has a colon or an all-digit last label, so no domain ever matches.
- The routers run at **priority 1**, the lowest there is. Any route that names the address itself still wins: a domain list may hold an IP address, and its app keeps working.
- They refuse with **403 Forbidden** through an IP allow list that no client is on (`0.0.0.0/32`). Traefik has no way to drop the connection instead.
- They are kept out of the request log (`observability.accessLogs: false`), so Analytics counts only traffic to your domains.
- HTTPS uses the router's placeholder certificate, which such a request already got. Nothing here asks Let's Encrypt, and Let's Encrypt's own checks always reach the router first.

What doesn't change:
- A request to a domain that no app has keeps the router's own 404. It is still recorded, so a mistyped or forgotten domain shows in Analytics as "No service".
- The console never goes through these routers. Its route names its hostname. Without a hostname, the console is reached on its own published ports (4321 and 3000), not through the router.

Requests already recorded stay until the log cleanup or "Delete all request logs". The note under the requests table says the router refuses such requests and doesn't record them.

Tested against Traefik v3.7.18 (the router's pinned image):
- These requests got 403 and were not logged:
  - `Host: 198.51.100.23`, with and without a port;
  - a bare request to `127.0.0.1`;
  - `[2001:db8::1]`, with and without a port;
  - HTTPS and HTTP/2 to the address.
- A route for `app.test` and a route naming `203.0.113.7` both answered normally.
- These kept the router's 404 and were logged: `unknown.test`, `cafe` and `1.2.3.4.example.com`.

## 35.2 A friendlier Agent chat

These change the look in 19.4 and 21.10 for the chat only. The rest of the console keeps 6px corners.

- **Reading:**
  - Answers are 14px on 23px lines; headings, lists and tables are a step larger.
  - Turns sit 32px apart.
  - Code cards and tables have 10px corners, and code cards have a tinted head.
- **Your message:**
  - Your message is a rounded bubble (18px corners, 14px text) on the right.
  - Under it, while the pointer is over it (always on touch screens), are when it was sent ("2 minutes ago", the full date on hover) and a Copy button.
- **Steps:**
  - A step is a quiet line in the dimmed text colour, with the chevron right after its words; it lights up under the pointer.
  - Two or more steps in a row that succeeded fold into one line: "3 steps · Listed projects · Listed servers · Read project ›". Opened, it lists each step's own row, with a hairline on the left.
  - A step that is running, failed, stopped or needs permission keeps its own row and splits the run, so nothing that needs you is folded away.
  - "List deployments" keeps its own row too, for the deployments it shows.
  - A run that grows while the Agent works keeps its place, and stays open if you opened it.
- **Working:**
  - The Agent's mark turns beside what it is doing; a light passes over those words; the time and "esc to stop" follow.
  - While it waits for your answer, the mark rests.
  - With reduced motion, nothing moves.
- **Under an answer:**
  - Copy, Retry and Edit have icons.
  - Under the last answer they always show. Under older answers they show while the pointer is over the turn (always on touch screens).
- **Suggested follow-ups** are rounded pills with an arrow that moves on hover.
- **Cards:** forms and the permission card have 12px corners and more room.
- **The message box:**
  - It has 18px corners and lifts off the page with a soft shadow.
  - While you type, it has a soft ring; the shadow itself never animates (21.7).
  - "+", Deep research, Send and Stop are round.
- **Wording:** the row of a server command waiting for you reads "Asked you to run the command or not" (it read "Asked for you to…").

## 35.3 The Analytics filters

- **First line:** the host or path search, then the range ("24 hours", "3 days", "7 days", "30 days", "Custom"). The two day fields show only once Custom is picked.
- **Second line:**
  - The country and service filters. A filter in use is outlined and filled.
  - Status is one group of four toggles, each with its colour's dot: 2xx green, 3xx blue, 4xx amber, 5xx red.
- **Filters in use:** one chip each ("Country 🇮🇳 India ×"). A chip's link drops only that filter, and "Clear filters" drops them all.
- Every control is 28px tall.
- **On phones:** the range and the status toggles fill the width, and the two filters share a line.

The page's address and what it filters are unchanged.
