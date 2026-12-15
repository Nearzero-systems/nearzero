# 39. Automatic hostnames, easier to read (2026-12-15)

The owner's request after 1.4.3, with a screenshot of Domains → Hostnames → Automatic hostnames: the panel was hard to read, with no clear place to start. Its title repeated the tab's name; its description named a made-up address; every server showed the same weight of text, a sentence that repeated the line above it and a grey "Show DNS record" that didn't read as a button; and the record's value sat at the far right of the card, away from its name. They asked for it to be made readable, with ⓘ buttons where they help.

This changes how 32.3's panel and the server dialog's app address card look; what each status says and when Check again appears are as 32.3 has them.

## 39.1 The panel's head

- **Title:** "DNS for each server", since the tab already says "Automatic hostnames". Beside it, an ⓘ holds what the old description said: every app gets its own hostname with HTTPS, and one DNS record per server covers all of its apps.
- **A line at a glance** at the right, with a dot in the tone of the worst status: "All 4 ready" (one server: "Ready"), or the counts with what needs something first, like "1 pointing elsewhere · 1 waiting for DNS · 3 ready" ("couldn't be checked" and "not set up" between). Check again updates it in place.

## 39.2 A row per server

- **Order:** the rows that need something come first: Points elsewhere, Waiting for DNS, Couldn't check, then Not set up, then Ready. Otherwise the order is as before (the Nearzero host first, for those who may use it).
- **One line, read left to right,** in columns that line up from row to row: the server's name, its status, the hostname its apps get (`*.nolimit.example.com`) with an ⓘ, and at the end "DNS record" with a chevron when the record is only there for reference.
  - The ⓘ says what the address gives, like "Apps on this server get addresses like web.nolimit.example.com, with HTTPS. This one DNS record covers all of them." (before the record points here: "Once its DNS record points to the server, …"; before setup: "Once the server is set up and its DNS record points to it, …").
- **Ready and Not set up stay that one line.** A Ready row's sentence is what its ⓘ says, so it isn't shown again; Not set up shows its sentence ("This server needs setup before its apps get addresses."). "DNS record" opens and folds the record.
- **Anything else needs doing,** so under the line come the sentence that says what (32.3's, unchanged), then the record, then Check again:
  - The record is a small table as wide as what it holds: Type, Name and Value side by side, the name and the value each with Copy (the type is one letter, and has none).
  - Under it, where it goes: "In the domain example.com, as DNS only (not proxied)." with an ⓘ: if the DNS provider can proxy the record (Cloudflare's orange cloud), turn that off for this one, since the name has to reach the server itself to get its certificates.
- The HTTPS sentence and Learn more stay under the rows.
- **Phones:** the name with its status on one line, the hostname with its ⓘ on a line of its own (so it never breaks), then "DNS record"; the record fills the width and its fields stack, each keeping its Copy button.
- **The server dialog** (Overview and DNS tab) uses the same row without the server's name: the status, the hostname with its ⓘ, and "DNS record".

## Acceptance

The browser check for 32.3 (e2e/round-u1.e2e.ts) checks the title and its ⓘ, the line at a glance before and after Check again, the order (Points elsewhere, Waiting for DNS, then Not set up before Ready), a Ready row as one line whose ⓘ opens with what the address gives and whose "DNS record" opens the record, a waiting row's record with Copy on the name and the value only and the ⓘ on DNS only, and the record folding away once Check again finds it. Its phone check finds nothing cut off or overflowing at 375px in every theme, with the record's fields stacked. Screenshots in Light at 1440px and in Light and Dusk at 375px.
