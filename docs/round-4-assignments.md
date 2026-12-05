# Round 4: building 1.1.0-dev

Source: [spec 32](../spec/32-owner-requests-1-1.md). Each section's bullets are its acceptance lines.

Rounds U1, U2 and U3 are merged into main (2026-12-04). They built 32.1 to 32.9. The items below are built one at a time, on main, in this order. Each one lands as its own signed-off commit or commits, with lint, typecheck and unit tests passing, before the next one starts. This file is updated when an item lands.

| # | Item | Status |
|---|---|---|
| 1 | 32.18 Deployments list: one-line descriptions, Status never cut | Done (65e57c6). Between 1024 and 1279px, names are cut sooner so every column fits. |
| 2 | 32.19 Analytics request log: long paths cut with an ellipsis | Done (8be3d2f). User agents and referrers show whole in the request's drawer, since the log has no column for them. |
| 3 | 32.20 Countries for request traffic from a built-in table | Done (209626c). The table is 2.2 MB and is built at release (checked with a real `docker build --target country-table`). From 640 to 1279px the Country cell shows the flag and code, with the name on hover, in the filter, card and drawer. |
| 4 | 32.10 One uninstall removes everything | Done (a555e10, 2d5fc0d, 08e1f18, 92d7699). New suite `bun run --cwd e2e test:uninstall` passes 11/11, and `test:install` 37/37. A runner without passwordless sudo reports "failed" and its server is named with the command to run there. |
| 5 | 32.12 The setup dialog's banner tells the truth | Done (10378ef). |
| 6 | 32.14 Setup checks that the server can reach Nearzero, first | Done (4224e1b). `test:server-setup` passes 15/15, with Ubuntu and Alpine. Setup also goes on when only the fallback link port answers, since the runner would use it. Shared (100.64/10) addresses get a warning too. |
| 7 | 32.11 Members get the servers they're given, and the Agent respects it | Done (5a0c072, 0d75fd7). A service the member was given stays usable on a server they weren't given, with the server shown as "another server" in names, logs, errors and the Agent. Still open for 32.13: automatic hostnames carry a slug of the server's name, and failed-deploy notifications aren't redacted. |
| 8 | 32.13 Give access to specific things, and show only what's given | Done (be4873d, 3036228, 3721ec8). One test matrix covers every kind on every surface, and fails when a filter is removed. Migration 0983 keeps what existing grants could see. Analytics opens to members holding the new "See Analytics" capability, counting only their services' traffic, which changes spec 13. Known limits: automatic hostnames carry a slug of their server's name, and hostnames in a zone not given carry the zone's name. |
| 9 | 32.15 Leftovers from round 3 | Done (8d078f6, 4cf1cdb, ec6caed). `test:backups` passes 12/12, `test:deploys` 17/17. A shared volume is backed up or restored only by someone who may do that to every app using it, checked again when the run starts. The Node.js retry covers npm, Yarn, pnpm and Next.js refusals; only npm's was seen in a real build, and the Railpack retry has no end-to-end case. The deploys suite's secrets test no longer hangs (d68ed61): on Bun 1.3.10 its watcher loop could miss its stop flag. |
| 10 | 32.22 Builds work on Docker 29 servers (added 2026-12-04, found by the owner) | Done (d373dd0, b92faf0, 3b8b377, ad7efb7). On Docker 29 before the fix, the Railpack test failed with the owner's exact message; after it, Railpack deploys. The runner and control plane read Docker's JSON, and only "no such" means missing. Every end-to-end host now runs Docker 29 with the containerd image store, and all ten suites pass there (124 tests). Not covered end to end: Docker 29 on the classic image store, which servers upgraded from 28 keep (unit tests cover both shapes). |
| 11 | 32.21 Nothing new is deployed on the Nearzero host (added 2026-12-04) | Done (eede599, 0abd71c). The console, the API and the Agent refuse the host for everyone, with "Nearzero's own machine isn't a place to deploy. Choose one of your servers."; the picker lists ready servers and chooses the first. Services already on the host keep working, and the Compose, M10, uninstall and domains suites prove it. Not yet seen in a browser (needs the owner's sign-in). |
| 12 | 32.16 Third-party notices | Done (c0aa779). `bun scripts/notices/build.ts` makes THIRD_PARTY_NOTICES from what the image really bundles (77 npm packages; Railpack, Nixpacks and pack), with every license text kept in `notices/licenses/`; CI and the release fail when it's out of date. A real image build has `/app/LICENSE`, `NOTICE` and `THIRD_PARTY_NOTICES`, identical to the repository's. Reported on every run: piccolore 0.1.3 declares ISC but has no license text anywhere upstream; tweetnacl is Unlicense. The libraries compiled inside the builder binaries aren't listed one by one. |
| 13 | 32.17 Repository basics (the parts inside this repository) | Done (ba53e06). SECURITY.md asks for reports through GitHub's private vulnerability reporting. A version with a pre-release part is published as a GitHub pre-release, never Latest (tested in `scripts/release/version.test.ts`). For the owner: which versions get fixes (written as "the newest release"), turning on private vulnerability reporting, and the repository's description, website and topics, which are changes on GitHub itself. |

### Fixes from the independent review (2026-12-05)

Three reviewers checked 32.1 to 32.22 against the code, and the console's 22 browser suites were run: 13 passed, 9 failed, mostly because they still create services on the Nearzero host. What they found is spec 32.23.

| # | Item | Status |
|---|---|---|
| 14 | 32.23a Access: nothing not given reaches a member (notification delivery, backup destinations, shared volumes, zone records, shared chats, counts, errors) | Done (a234a8f to 07a80f0, 9261b85, 7e75f67, 288d703, 60445a9, 8e50cca, b50a0ce). Covers: channels send only what their person may see; Monitoring's alert count; email channels with the workspace's email; destinations others use; shared volumes and their schedules; the Agent keeping shared volumes shared; shared Agent chats, their files and links following the viewer; redaction in any letter case; zone records; no counts of what isn't given; taken names and addresses say only that; the access dialog's sentences. A shared volume's backup logs no longer count other apps' containers. Every new test failed on the old code. Unit tests 2862 pass, 0 fail. Migration 0985. After an upgrade, a channel or schedule whose creator has left stops until someone takes it over, and says so. Known limit: a member who may manage channels can send test emails through the workspace's email with no rate limit. Not yet seen in a browser (the final browser check covers it). |
| 15 | 32.23b Installing and uninstalling (control plane down, setup leftovers, 0.1.x leftovers, the move commands, safe output) | In progress |
| 16 | 32.23c Server setup and the console (Settings → Domain wording, Ready without reload, stale runs, Checks wording, Docker answers, reach edge cases, DNS tab, email field, country names) | Done (6f6ba3f, 1602546, 252e5c5, b099a23). `test:server-setup` 15/15 and the round-u1, round-u2, countries and server-setup-dialog browser suites pass. Unit tests pass (two failures in a full run passed alone: both read state other suites were writing to the shared test database at the same time). Round-u1's failure was a race in the test, not the product. Known limit: a run that went quiet ends as failed when someone looks (its dialog, the Servers page or the setup view), not by itself in the background. |
| 17 | 32.23c The console's browser suites pass with 32.21 | In progress |
| 18 | 32.24 Tests run on the newest Docker too (asked by the owner, 2026-12-05) | In progress |
| 19 | 32.25 Servers' runners update themselves after an upgrade (the owner's choice, 2026-12-05) | In progress |

Decided by the owner (2026-12-05): in 1.1.0-dev, Analytics counts only the Nearzero host's router (spec 13), so apps deployed after 32.21 aren't counted. Counting every server's requests is 1.2.0-dev work, spec 33.4.

After these: an independent check of every line of spec 32 (32.1 to 32.20), the full suites, sweeps and Docker-host tests, then version 1.1.0-dev.

## Rules for every item

- Read the spec, `ARCHITECTURE.md`, `CONTRIBUTING.md` and the code in this repository. Nothing outside it.
- Commits are signed off (`git commit --signoff`) as the repository's configured identity, with no AI attribution trailers. No pushing, no stash, no history rewrite.
- New database changes are new numbered files in `apps/control/migrations`.
- Docker used by tests: names `nz1-*` only, never host ports 80, 443, 3000, 4321, 5432, 6379 or 53, and remove containers with `docker rm -v`.
