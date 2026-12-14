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
  - Your message is a rounded bubble (14px corners, 14px text, a faint fill and edge) on the right, as in the website's demo.
  - Under it is when it was sent, always (see **Times**), and a Copy button while the pointer is over it (always on touch screens).
- **The work line** leads every answer, as in the website's demo:
  - While the Agent works: its mark (nine dots) pulsing, what it is doing with a light passing over the words, three dots, the time it has taken ("1m 26s") and "esc to stop".
  - While it waits for your answer, the mark rests and the timer stops.
  - Done, the mark rests beside the turn's footer: "Worked for 1m 26s · 5 steps", or "Stopped after 12s".
  - The mark is in the text colour in Light and Dark, and violet in Dusk. With reduced motion, nothing moves.
- **Steps:**
  - Steps in a row are one list under a hairline that starts below the mark, whatever their state: a round tick (a cross when it failed, a square when stopped, a lock when it needs permission, a spinner while it runs), what the step did, and its target in a fainter colour.
  - A step with more to show (its result, or why it failed) opens on a click; its chevron shows on hover, on focus and while open (always on touch screens). Why a step failed shows under it.
  - Words, a form or a notice between steps end a list, so the answer reads in the order it happened.
  - A list longer than 8 steps shows its last 6 and "N earlier steps" above them; a step that failed, stopped or needs permission never folds away.
  - A list that grows while the Agent works keeps its place.
- **Times**, under your message and at the foot of the answer (when it finished), in your own time zone (the browser's; the first paint uses the `nz_tz` cookie):
  - "Just now", "45 seconds ago", "12 minutes ago", "3 hours ago" for the first 23 hours;
  - then the time it happened, "Yesterday, 4:12 PM", until two days have passed;
  - then "3 days ago", and after 30 days the date, "Nov 2, 4:12 PM";
  - the full date and zone on hover, "Saturday, December 12, 2026 at 6:30 PM UTC". They keep themselves current.
- **Under an answer:**
  - When it finished (see **Times**), always shown.
  - Copy, Reply, Retry and Edit are icon buttons, each named by a small dark tip on hover or keyboard focus ("Copy", "Reply", "Ask again", "Edit your question").
  - Reply quotes the answer into the message box and puts the cursor there, so the next message answers it. It shows only to the session's author.
  - Under the last answer they always show. Under older answers they show while the pointer is over the turn (always on touch screens).
- **Selected text:** selecting words in an answer or a question brings up a small dark bar above them once the pointer lets go (or as the keyboard selects): "Ask Agent" quotes them into the message box (for the session's author), and Copy copies them. With no room above, it sits below the words; it goes away when the selection does or the chat scrolls. Its fill is opaque in every theme (B3-08).
- **Suggested follow-ups** are rounded pills with an arrow that moves on hover.
- **Cards:** forms and the permission card have 12px corners and more room.
- **The message box:**
  - It has 18px corners and lifts off the page with a soft shadow.
  - While you type, it has a soft ring; the shadow itself never animates (21.7).
  - "+", Deep research, Send and Stop are round.
- **Wording:** the row of a server command waiting for you reads "Asked you to run the command or not" (it read "Asked for you to…").

## 35.3 The Analytics filters (rewritten 2026-12-14)

The owner found the filters wrapping over three lines at a 1000px window and asked for one line: the time and dates under one dropdown with a custom choice, Refresh as an icon, the rest under a Filters dropdown, and a way to clear the filters.

- **Title row:** "Analytics" with "Recording requests" (or "Request logging is off") on the left; on the right "Last refreshed 13:42:27" in small grey text (32.33), Refresh and Settings.
  - Refresh is an outlined icon-only button with the refresh arrow. Its name is "Refresh"; "Last refreshed …" is its description and its hover text ("Refresh", then "Last refreshed 13:42:27 · 3 min ago" on a second line), kept current with the text. The arrow turns while the page is read again.
- **One line under it**, left to right; it never wraps from 640px up:
  - **The host or path search** ("Filter by host or path…"), taking the room left. Enter applies it (`q`).
  - **The time button**, saying the range: "Last 24 hours", "Last 3 days", "Last 7 days" or "Last 30 days", or a custom range's days in the browser's time zone, "13 Dec – 14 Dec" ("13 Dec" for one day; with the years when a day isn't in this year). Its panel:
    - the four presets as a menu, the one in use ticked. Picking one applies it at once (`range=24h|3d|7d|30d`). The arrow keys, Home and End move between them without picking; Space or Enter picks; picking the one in use only closes the panel.
    - "Custom range": From and To date fields (they show the current range's days) and Apply. Apply sends the first day's start to the last day's end in the browser's own time (`range=custom&from=…T00:00:00.000&to=…T23:59:59.999&tz=<offset>`); a day left empty gets the focus instead. Enter in a day field applies too. Changing a day alone sends nothing.
  - **Filters**, a button whose panel holds Country ("All countries", `country`), Project ("All projects", `project`), Service ("All services", `service`) and Status, the four toggles each with its colour's dot: 2xx green, 3xx blue, 4xx amber, 5xx red (multi-select, `status`). Each change applies at once, as before (a new project clears the service). The page that comes back opens the panel again with the same field focused, so several filters can be set in a row; Escape or a click elsewhere closes it.
    - The button shows how many of the four are in use as a small blue count ("Filters 2"; screen readers hear "Filters 2 in use"), and names them on hover ("Country: 🇯🇵 Japan", "Status: 4xx, 5xx").
  - **Clear filters**, a grey text button at the end, only while anything differs from the page as it first opens: the search, a range other than 24 hours, a country, project, service or status. It drops them all (and the sort), back to the page's plain address.
- A button whose panel filters (a range other than 24 hours, any filter in Filters) is outlined and filled, as a filter in use is everywhere. A select in use in the Filters panel is too.
- The chips of filters in use are gone: the time button, the count and the panel's fields show them.
- Every control on the line is a 26px button or field (21.9a), and both panels are the console's menus and popovers (21.5), in Dusk with the moonlit top edge. Every colour is a theme token, so Light, Dark and Dusk each render right.
- **On phones (under 640px):** the search fills a line of its own; the time button and Filters follow on the next, with Clear filters at its right. Nothing scrolls sideways, and the panels stay inside the screen.
- Keyboard and screen readers: the buttons say they open a dialog and whether it is open; the time button reads "Time range: Last 24 hours"; opening a panel puts the focus on the range in use (or the first day of a custom range) or on the first filter, and Escape closes it and gives the focus back to its button.

The page's address and what it filters are unchanged: the same parameters, sent as a GET form the console's router follows.

**Acceptance (35.3, 2026-12-14)**

- Unit tests: what the time button says for each preset, a custom range, one day, days in another year and days that can't be read; the toolbar's markup (one form, the panels' fields, the icon-only Refresh) and its one-line and phone styles.
- Browser tests, in Light, Dark and Dusk at 375, 768, 1024, 1280 and 1440px: the search, the time button and Filters share one line from 768px up and wrap as above at 375px, inside the screen; the country filter in the Filters panel narrows the table, the panel opens again, and the button counts it with Clear filters at the end of the line; a preset by pointer and by keyboard, custom days with Apply, and Clear filters back to the plain address; a status toggle in the panel filters at once.
