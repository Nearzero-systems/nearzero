# Nearzero 1.0 product specification

This specification describes what Nearzero 1.0 does: what people see, do and get, with rules, limits, error cases and acceptance criteria. It contains no code and does not describe how today's code is built. Engineers build 1.0 from these files alone.

Status: draft for the owner's review, written 2026-11-25 against the behavior of release 0.1.77.

## How to read it

- Quoted text in "double quotes" is the wording people see. Keep it unless a later review changes it.
- "Today" describes 0.1.77; "1.0" describes what to build. Where they differ, 1.0 wins.
- **Acceptance** lists are the tests a milestone must pass ([26-build-plan.md](26-build-plan.md)).
- Capabilities the Agent has must also exist in the console (principle 1 in [01-vision.md](01-vision.md)).

## Files

| # | File | Covers |
| --- | --- | --- |
| 01 | [01-vision.md](01-vision.md) | Vision, positioning, audience, what 1.0 must do on day one, product principles |
| 02 | [02-concepts.md](02-concepts.md) | Concepts and how they relate |
| 03 | [03-install-and-cli.md](03-install-and-cli.md) | Install, upgrade, uninstall, the `nearzero` server command |
| 04 | [04-identity-and-access.md](04-identity-and-access.md) | Sign-in, registration, onboarding, workspaces, invitations, profile, members and access policies, model and research keys |
| 05 | [05-projects-environments-variables.md](05-projects-environments-variables.md) | Projects, environments, service copies, variables |
| 06 | [06-applications.md](06-applications.md) | Applications: sources, builders, deploys, push deploys and webhooks, logs, terminal, ports, mounts |
| 07 | [07-compose.md](07-compose.md) | Compose |
| 08 | [08-databases.md](08-databases.md) | The six databases, connection URLs, public ports, backups and restore |
| 09 | [09-servers-and-ssh-keys.md](09-servers-and-ssh-keys.md) | Servers, setup, validation, security audit, the server DNS card, SSH keys |
| 10 | [10-domains-and-certificates.md](10-domains-and-certificates.md) | Hostnames, per-server hostnames, managed DNS, certificates |
| 11 | [11-deployments.md](11-deployments.md) | The deployments list and detail, the notifications bell |
| 12 | [12-tasks.md](12-tasks.md) | Scheduled tasks |
| 13 | [13-analytics.md](13-analytics.md) | Request logs and analytics |
| 14 | [14-monitoring.md](14-monitoring.md) | Metrics and alerts |
| 15 | [15-notifications.md](15-notifications.md) | Notification channels and events |
| 16 | [16-git-providers.md](16-git-providers.md) | GitHub, GitLab, Bitbucket, Gitea |
| 17 | [17-backup-destinations.md](17-backup-destinations.md) | Destinations, volume backups, shared backup rules |
| 18 | [18-settings.md](18-settings.md) | Settings hub, About Nearzero, router files |
| 19 | [19-agent.md](19-agent.md) | The Agent: chat, sessions, lifecycle, guided flows, secure forms, policies, provider, attachments, research, safety |
| 20 | [20-agent-capabilities.md](20-agent-capabilities.md) | Everything the Agent can do, with its policy gate |
| 21 | [21-design-system.md](21-design-system.md) | Light, Dark and Dusk themes, tokens, fonts, layout, phone layout, plain-HTTP constraints |
| 22 | [22-security-and-permissions.md](22-security-and-permissions.md) | Roles, instance administrators, permission matrix, request rules |
| 23 | [23-non-functional.md](23-non-functional.md) | Reliability, upgrades, secrets, performance, compatibility, accessibility, privacy |
| 24 | [24-known-gaps.md](24-known-gaps.md) | Problems in today's product that 1.0 must close |
| 25 | [25-open-decisions.md](25-open-decisions.md) | Architecture, license for paid parts, migration from 0.1.x, the 1.0 stack, smaller decisions |
| 26 | [26-build-plan.md](26-build-plan.md) | Milestones, definition of done, test strategy |
| 27 | [27-dropped.md](27-dropped.md) | What 1.0 does not build |
| 28 | [28-clean-room.md](28-clean-room.md) | Clean-room roles, rules and provenance checks |
| 29 | [29-migration.md](29-migration.md) | Moving a 0.1.x install to 1.0: the export bundle and import rules |
| 29a | [29a-bundle-records.md](29a-bundle-records.md) | The export bundle field by field: bytes, manifest, every record kind and its labels |
| 30 | [30-parity-round-2.md](30-parity-round-2.md) | Parity round 2 (2026-11-27): every remaining gap with 0.1.79, as acceptance lines (30a to 30d) |
| 31 | [31-parity-round-3.md](31-parity-round-3.md) | Parity round 3 (2026-11-28): round 2 gaps still broken and new gaps with 0.1.79, as acceptance lines (31a to 31d) |
| 32 | [32-owner-requests-1-1.md](32-owner-requests-1-1.md) | The owner's requests for 1.1.0-dev (2026-11-29): server dialog tabs, plain hostnames, animated sidebar icons, Settings → Domain, policies in Add user, Resend key, removing 0.1.x, phone width |
| 33 | [33-owner-requests-1-2.md](33-owner-requests-1-2.md) | The owner's requests for 1.2.0-dev (2026-12-04): pull request previews, rollbacks, app copies and several servers per app on the runner (no Swarm), and Analytics for every server (added 2026-12-05) |
| 34 | [34-agent-on-servers.md](34-agent-on-servers.md) | An Agent that works on servers (2026-12-12): commands over SSH with each change approved, checks from the outside, secrets hidden in output |
| 35 | [35-ip-block-chat-filters.md](35-ip-block-chat-filters.md) | After 1.3.0 (2026-12-12): requests to a server's IP address refused and not recorded, a friendlier Agent chat, tidier Analytics filters (one line since 2026-12-14) |
| 36 | [36-server-cleanup-now.md](36-server-cleanup-now.md) | After 1.4.0 (2026-12-13): Clean up now on every server, removing stopped containers Nearzero doesn't manage after listing them |
| 37 | [37-firewall-and-request-logs.md](37-firewall-and-request-logs.md) | After 1.4.1 (2026-12-14): request logs on every server, then Firewall rules that save and publish, then the router applying them |
| 38 | [38-structured-log-lines.md](38-structured-log-lines.md) | After 1.4.3 (2026-12-15): a structured logger's JSON lines drawn as their level, request, message and short fields, opening to every field; one Logs toolbar with Show, a level filter and a live dot |
| 39 | [39-automatic-hostnames-readable.md](39-automatic-hostnames-readable.md) | After 1.4.3 (2026-12-15): Automatic hostnames easier to read: "DNS for each server" with an ⓘ and a line at a glance, rows that need something first, one aligned line per server with an ⓘ, and the record as a small table only where something needs doing |
| 40 | [40-agent-greeting-font.md](40-agent-greeting-font.md) | After 1.4.4 (2026-12-15): Dusk's Agent greeting in the landing's headline type, Bricolage Grotesque 600 with the second line in soft blue, upright |
| 41 | [41-agpl-license.md](41-agpl-license.md) | After 1.4.4 (2026-12-16): Nearzero's license moves from Apache 2.0 to AGPL 3.0 (AGPL-3.0-only) |
| 42 | [42-service-pages-redesign.md](42-service-pages-redesign.md) | After 1.4.5 (2026-12-19): service pages, previews and the services list redesigned: Visit beside a ⋯ menu with icons, previews as a list with screenshots, a preview's and an app's summary beside the site's screenshot, services as cards, and a Source code link |
| 43 | [43-site-screenshots.md](43-site-screenshots.md) | After 1.4.5 (2026-12-19): a screenshot of every deployed app and preview, taken by its runner after each deploy goes live in a locked down browser container that reaches only the app and the public web, kept as the service's newest and served to whoever sees it |
| 44 | [44-firewall-redesign.md](44-firewall-redesign.md) | After 1.4.5 (2026-12-19): the Firewall's tabs redesigned: one unpublished changes bar, the checks in order on Overview, Traffic as a tab of its own, rules as plain sentences with a ⋯ menu and Delete rule, real fields on Addresses, Settings as two column cards |
| 45 | [45-sign-in-onboarding-domain-redesign.md](45-sign-in-onboarding-domain-redesign.md) | After 1.4.7 (2026-12-22): sign in and onboarding split with the console's Agent at work on the right, the console's address as onboarding's third step, Settings → Domain as one table |
| 46 | [46-security-updates.md](46-security-updates.md) | After 1.4.7 (2026-12-23): every server installs its system's security updates by itself each day, never restarting or updating Docker; the Security tab shows where it stands, with Update now, and Restart, which brings every service back (2026-12-25) |
| 47 | [47-status-page.md](47-status-page.md) | After 1.4.7 (2026-12-23): one public status page per workspace, at Nearzero's address or the workspace's own domain, with every chosen service checked each minute, 90 days of uptime and downtime notifications |
| 48 | [48-model-providers-and-console-polish.md](48-model-providers-and-console-polish.md) | After the status page (2026-12-24): the Agent on any one of six model providers with its models fetched from the provider, the status page moved into Settings, the Services page cards (Visit, one line per deploy), hover fills instead of underlines, smoother folds and a larger sign-in picture |
| 49 | [49-company-sign-in-audit-and-guided-setup.md](49-company-sign-in-audit-and-guided-setup.md) | After the model providers (2026-12-24): single sign-on with OpenID Connect or SAML, SCIM, two-factor required for a workspace, an audit log page with export, the access report, and the owner's first run as a guided setup that also asks for the email key |
| 50 | [50-clearer-console.md](50-clearer-console.md) | After company sign-in (2026-12-24): every page makes sense on a first visit: the password form before single sign-on, an eye in password fields, sections that start closed, a calmer bell, and new Previews, Variables, Backups, Logs, Advanced and Firewall overview pages |
| 51 | [51-visits-one-width-and-own-roles.md](51-visits-one-width-and-own-roles.md) | After 1.4.8 (2026-12-24): requests listed as visits on Analytics too, without seconds; one width and fewer lines; the person's own domain first; a picked project or server as an attachment; a workspace's own roles; and saving single sign-on goes straight to the test |
| 52 | [52-audit-log-copies.md](52-audit-log-copies.md) | After 1.4.10 (2026-12-26): copies of the audit log in storage the workspace controls: an S3 compatible bucket (one of its backup destinations) or a signed HTTPS webhook, sent about every five minutes from the oldest event kept, with a test, a state the person can see, and retries |

## Changes from today's product at a glance

1.0 keeps today's behavior unless a file says otherwise. The deliberate changes:
- The console gains what only the Agent or the API could do: creating Compose services, app ports and mounts, runtime logs for apps and databases, server security audit, service and server tasks on the Tasks page, removing hostnames and zones, renaming and deleting environments, Bitbucket and Gitea source editing, database Start and image change, per-server metrics and alert thresholds, a Profile link, cancelling deployments.
- Security gaps in [24-known-gaps.md](24-known-gaps.md) are closed.
- "Workspace" replaces "organization" in everything people read, except where [21-design-system.md](21-design-system.md) 21.10 keeps the original's word (the organization switcher and its dialogs, and wording shown on the 0.1.79 screens).
- Items in [27-dropped.md](27-dropped.md) are not built.
