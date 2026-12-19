# 44. The Firewall pages, redesigned (2026-12-19)

The owner's request after 1.4.5: the Firewall (spec 37) needed a far better interface. Before, the live status floated on a line of its own and the unpublished changes showed twice; the Overview repeated the server's name, filled its checks with "refused" when nothing was counted, and said "no counts yet" four times; the Rules were a table with an Order column, a column of dashes, switches off screen on phones and no way to delete an added rule; the Addresses had inputs that didn't look like fields; and Settings was a narrow column with Save apart from its cards.

What each rule does, what Publish sends to the server and who may change what are as spec 37 has them; this is how the pages look.

## 44.1 Every tab

- **The title row** keeps Server (a labelled dropdown) and Strict mode, which carries a dot while it is on.
- **The status** sits at the right of the tabs with a coloured dot: live, waiting to publish, or the sample's "nothing is sent to the server".
- **Unpublished changes** are one bar: how many, what changed ("Allow only office and VPN was edited, and Requests at once is new") and when they were saved, with Discard and "Publish to {server}". On phones the two buttons share a line under the text.

## 44.2 Overview

- **How requests are checked:** one card with the six checks in the order the router runs them (blocked addresses, IP address requests, scanner paths, allow lists, rate limit, your apps), each numbered, with On, Off or Always on, what it holds ("14 addresses, checked first"), a link to where it is set, and its count when the server counts. The card shows what the server runs, not the unpublished draft. Rate limit counts the limits at once too, and strict mode while it is on. Six across on wide screens, three on middle widths, a list on phones. Under it, the note on where addresses come from, with a link to Settings.
- When the server counts, the card's description says which range the counts are from and links to Traffic (44.6) for the same range, which has them over time. The range stays when the server changes.

## 44.3 Rules

- One card, with New rule in its head and the order rule ("Checked top to bottom…") under the title. Rows are in the order the router runs them (blocked addresses, blocked countries, the IP address, scanner paths, allow lists, rate limits, limits at once), and rules of one kind in the order they were added, so a new rule takes its place among its kind rather than at the bottom.
- A rule is checked as the control plane checks it before it is saved: addresses as written there ("192.168.001.1" is refused), the same address written two ways is a repeat, domains without wildcards, paths without spaces or quotes, and numbers within the limits. Switching on a rule that isn't ready (an allow list with no domain) opens its editor saying what it needs.
- **Each rule is a row:** its place, its name with Edited or New, one plain sentence of what it does ("Each address gets 20 requests a second, in bursts of up to 50, on every domain. More get 429 Too Many Requests."), the answer it gives (403, 404 or 429), its count in the last 24 hours when counted, its switch (or "Always on"), and ⋯ with Edit rule, Open blocked addresses where it applies, and Delete rule in red for the kinds New rule adds.
- The rule being edited is marked; the editor opens beside the list on wide screens and under it on phones, with a hint for the chosen kind. "How publishing works" is a fold, closed.

## 44.4 Addresses

- Adding takes real fields: the address, a note beside it, and Block or Allow.
- Lists of 8 or more have a filter, with "No address in this list matches" when nothing does. Rows wrap rather than cut anything off.

## 44.5 Settings

- Each setting is a card of two columns on wide screens: its title and what it does at the left, its fields at the right; one column on phones.
- Strict mode says whether it is on now, with Turn on now or Turn off. Save sits in a card of its own that says what saving does (it adds to the unpublished changes).

## 44.6 Traffic

The owner's follow up the same day: traffic is a tab of its own, after Overview (Overview, Traffic, Rules, Addresses, Settings), so Overview is only how requests are checked.

- **When the server counts:** "Traffic in the last 24 hours" with the range (1 hour, 24 hours, 7 days) at the right; four figures (Requests, Stopped, Reached your apps, Stopped most by); the chart; Most stopped addresses (two lines per address on phones, with a quiet Block or Unblock); Most refused paths; and Stopped on each server, whose rows open that server's Traffic.
- **When it doesn't:** one empty state, "No traffic counts yet", with Review the rules.

## Acceptance

The console's unit tests (test/firewall.test.ts) check each kind's sentence and answer code, the row's ⋯ menu with Delete rule only for added kinds, each overview check's state, and Traffic as its own tab after Overview with the traffic parts moved there. The browser check for spec 37 (e2e/m10.e2e.ts) drafts, publishes and sees the command reach the server. The sweep covers the five tabs with and without the sample, in Light, Dark and Dusk at 375, 768, 1024 and 1440px, and finds nothing cut off, overflowing or shadowed.
