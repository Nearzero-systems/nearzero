# Notification channels (M10)

Where a workspace's events go: chat apps, email, push services and webhooks. Implements spec 15 (all), 22.2 ("Nearzero restart" for the instance administrators' workspace), 22.3 ("Manage notification channels"), 23.4 (secrets sealed, never returned), 23.9 (the only outbound calls are to channels people configured).

## Who may do what

Owners and admins, and members with "Manage notification channels" (`notifications.manage`): see, add, edit, delete and test channels. Everyone else gets 403; another workspace's channel is "not found".

Channels are given one by one (spec 32.13): a member with the capability sees, edits, tests and deletes only the channels they were given (ticked, or "All notification channels, including new ones"); one they add is given to them. Others are left out of the list and its count, and their addresses answer 404 with the usual "not found" message.

**A channel sends only what its person may see** (spec 32.23a, 32.28f; `notifications/audience.ts`). Its person (`sends_for`, migration 0985) is whoever last set where it sends: who added it, then whoever really changes where it goes. A save repoints it only when a field that says where it goes holds something new: a URL, an address, a chat, a topic, or a secret (a webhook URL, a token, a key, the headers) typed with a value other than the stored one. Secrets are compared with the stored values by their SHA-256 digests, in constant time; a secret left blank or typed again unchanged changes nothing. Its name, its events and its looks (From address, priority, decoration, user name) never change its person, whoever saves them: an owner's channel whose events a member widens still sends what the owner may see, to where the owner set it. A save that doesn't repoint keeps the channel's permission to reach internal addresses and its last failure; one that does makes it the saver's, clears its last failure and lets it reach internal addresses only if the saver is an instance administrator. An event goes to a channel only when its person may see what the event is about: a deploy's or a backup's service (a shared volume's backup: every app using the volume), an alert's or a cleanup's server (the Nearzero host's: instance administrators only), a restart: instance administrators only. Its text and `data` then pass through that person's redaction: servers they weren't given read "another server", a destination they weren't given "Another destination", and a backup event names that destination nowhere, by its name, its bucket or its endpoint's host, in path-style or virtual-hosted addresses, in any string of the payload (the words the backup run views use). Owners and admins see everything, so their channels get everything. Channels from before 0985 count as set by whoever created them; one with no known creator sends for the workspace's owner. `PATCH` changes only what it is given: a rename keeps the channel's fields and events. A save applies only to the channel as it read it (its `updated_at`, to the microsecond): when another save or a Take over lands in between, it answers 409 "This channel changed while you were editing it. Reopen it and try again." and changes nothing, so two saves at once never mix a repoint with old settings (spec 32.29c). Deliveries don't count as changes.

**A channel whose person left the workspace stops** (spec 32.23a, 32.28f): it sends nothing, and nobody's sight takes over by itself. The list says `sendsFor.left`, the console shows "Stopped: <name> left the workspace" and, to people who may manage the channel, **Take over**, which first asks "This channel sends to where <name> set it. Taking it over sends what you may see there." `POST /notification-channels/:id/take-over` makes the caller its person and changes nothing else (not where it sends, its events or its secrets); it answers 409 "This channel's person is still in the workspace, so there's nothing to take over." when its person is still a member, and is audited as `notification-channel.taken-over` with the channel's name and who it was. The write applies only while the channel still sends for the person who left: when two managers take it over at once, one does and the other gets 409 "<name> already took this over.", naming who has it now (a member of the workspace, as the channel's `sendsFor` would), with nothing changed or audited for them (spec 32.29c). Removing a member says which of their channels stop ([identity.md](identity.md#members-and-invitations-spec-45-47)). A 1.1.0 channel whose stored failure still says its person left shows no failure; Take over clears it.

**Test messages are limited** (spec 32.28f): each person may send 10 an hour and 50 a day, counted together across channel tests (`POST /notification-channels/test`) and server alert tests (`POST /servers/:id/alerts/test`, [monitoring.md](monitoring.md)). A test through the workspace's email counts once per address. An alert test goes only to the subscribed channels the person sees, never to one they weren't given (spec 32.29c), and counts each of them. The messages are counted (`attempt_record`, bucket `test-message`) before anything is sent. Over the limit the test answers `{ ok: false, message: "You've sent a lot of test messages. Try again in <N> minutes." }`, with N when enough of the counted messages are an hour (or a day) old, and sends nothing. A test needing more messages than an hour allows (a workspace email to more than 10 addresses) goes when nothing else counts that hour, and then counts in full. No test goes past what's left of the day's 50, even the day's first (spec 32.29c): an alert test to channels that need more is refused with the same answer, N then saying when the day's counted messages have all left (24 hours when there are none). A test refused for its fields counts nothing.

## Endpoints

| Endpoint | Request | Response |
| --- | --- | --- |
| `GET /notification-channels` | | `{ channels: ChannelView[], total, can: { create, update, delete }, events }` (`events`: what this workspace may subscribe to; "nearzero.restart" only in the first workspace) |
| `POST /notification-channels` | `{ name, type, fields, events }` | 201 `{ channel, message: "Notification channel added" }` |
| `GET /notification-channels/:id` | | `{ channel }` |
| `PATCH /notification-channels/:id` | `{ name?, fields?, events? }` | `{ channel, message: "Notification channel saved" }`; 409 "This channel changed while you were editing it. Reopen it and try again." when it changed since this save read it |
| `DELETE /notification-channels/:id` | | `{ deleted: true, message: "Notification channel deleted" }` |
| `POST /notification-channels/test` | `{ type, fields, channelId?, name? }` | `{ ok: true, message: "Test sent. Check <type> for the message." }`, `{ ok: false, message: "Test failed: <reason>" }`, or over the limit `{ ok: false, message: "You've sent a lot of test messages. Try again in <N> minutes." }` |
| `POST /notification-channels/:id/take-over` | | `{ channel, message: "Channel taken over" }`; 409 when its person is still a member, or "<name> already took this over." when someone else took it over first |

```ts
type ChannelView = {
  id; name; type; typeLabel; events: string[]; eventsText /* "Deploys, Failed deploys" | "No events" */;
  settings: Record<string, value>;                       // never a secret
  secrets: Record<string, { saved: boolean; hint: string | null }>;  // provider webhooks: "https://hooks.slack.com/…"
  readable /* false when the install secret changed */; lastDeliveryAt; lastFailure /* "Last delivery failed: <reason>" */; lastFailureAt;
  sendsFor: { you: boolean; name: string | null; left: boolean };  // whose sight it sends with (null name: no owner)
  canTakeOver: boolean;   // its person left and the viewer may manage it
  createdAt; updatedAt;
};
```

The edit dialog says whose sight it sends with: "Sends what you may see." to its person, and to anyone else "Sends what <name> may see." (or, once that person left, "Stopped: <name> left the workspace") and "Changing where it sends makes it send only what you may see." (`channelPersonLines`).

Field problems come back as `fields["fields.<key>"]` (and `fields.name`), in the spec's words: "Bot token is required.", "Webhook URL must start with http:// or https://.", "Priority must be a number from 1 to 10.", "Enter the bot token again when you change where this channel sends.". Names are unique per workspace, ignoring case (409).

## The 12 types (spec 15.2; `CHANNEL_TYPE_INFO` in `packages/shared/src/notification-rules.ts`)

| Type | Fields (secret ones marked *) | Sent as |
| --- | --- | --- |
| Slack | Webhook URL*, Channel | POST `{ text, attachments: [{ color, text, fields, footer, ts }], channel? }`: the title, then one attachment in the event's color (green success, red failure) with the summary, links and a field per fact |
| Telegram | Bot token*, Chat ID, Message thread ID | POST `api.telegram.org/bot<token>/sendMessage` `{ chat_id, text (HTML), parse_mode: "HTML", message_thread_id?, reply_markup? }`; a deploy's log is an inline keyboard button "Deployment Logs" |
| Discord | Webhook URL*, Decoration (on) | POST an embed (title, description, color, fields, timestamp); Decoration puts an emoji before the title, and off sends the same embed without it |
| Lark | Webhook URL* | POST `{ msg_type: "interactive", card }`: a card with the title in the event's color, the summary, the facts as fields, and buttons ("View Build Details" for a deploy's log) |
| Microsoft Teams | Webhook URL* | POST a `message` with an Adaptive Card 1.4 (title, summary, facts, link) |
| Email (SMTP) | Send with this workspace's email settings (on), To addresses; with it off, SMTP server, Port (1–65535), User name, Password*, From address | With the workspace's settings, as below; else SMTP, where port 465 is TLS from the start and others upgrade with STARTTLS when offered |
| Resend | Send with this workspace's email settings (on), To addresses; with it off, API key*, From address | With the workspace's settings, as below; else POST `api.resend.com/emails` |
| Gotify | Server URL, App token*, Priority (1–10, 5), Decoration | POST `<server>/message` with `X-Gotify-Key`; markdown when decorated |
| ntfy | Server URL (https://ntfy.sh), Topic, Access token*, Priority (1–5, 3) | POST JSON to the server root `{ topic, title, message, priority, tags, click?, actions? }`; a deploy's log is a "Build details" view action |
| Mattermost | Webhook URL*, Channel, User name | POST `{ text (markdown), channel?, username }`; the user name is "Nearzero" unless one is set |
| Pushover | User key*, API token*, Priority (−2 to 2, 0); with 2, Retry (≥ 30) and Expire (1–10,800) | POST form to `api.pushover.net/1/messages.json` |
| Custom webhook | URL, Headers* (rows) | POST JSON with the headers: 0.1.x's flat fields and 1.0's `{ event, headline, summary, facts, link, tone, data, sentAt }` (below) |

- **Every message** says when its event happened (a "Time" fact, in UTC: a deploy's or a backup's end, a cleanup's run, a restart, an alert's sample, a test's send), and a deploy's message names the service kind ("Type": Application, Compose, or the database type). Buttons and links to the console need its public address; a link a chat app can't open (localhost, a single-label name) stays in the text.
- **The custom webhook's body** (spec 15.4): 0.1.x's flat fields, so receivers written for 0.1.x keep working after a move: `title` and `message` (0.1.x's fixed title and sentence per event, such as "Build Error" and "Build failed with errors"), `status` (`success`, `error`, `alert`), `type` (`build`; a backup's result, `success` or `error`; `docker-cleanup`; `nearzero-restart`; an alert's metric, `CPU` or `Memory`; `test`), `timestamp` (ISO, when the event happened: an alert's sample) and `date` (the same instant in the control plane's local format), and per event `projectName`, `environmentName`, `applicationName`, `applicationType` and `serviceType` (0.1.x kind names, `mongo` for MongoDB), `buildLink`, `domains` (every hostname, comma-separated, no scheme), `errorMessage` (`""` for a successful backup), `databaseType`, `databaseName` (the database dumped), `volumeName`, `backupSize` (a size in words), `serverName`, `cleanupMessage`, `alertType` (`server-threshold`), `currentValue`, `threshold`. 1.0's own fields sit beside them: `event`, `headline` (1.0's title), `summary`, `facts`, `link`, `tone`, `data` and `sentAt`.
- **The workspace's email settings** (spec 32.23a, 32.7): an Email (SMTP) or Resend channel sends with the same key, SMTP server and From address the Resend card in API keys and Members & access set (`workspaceRoute` in `email/transport.ts`), one mail to each To address, unless it has its own. `workspaceEmail` in its settings says which: a new channel uses the workspace's unless any of its own settings is typed; an edit keeps what was saved unless it says otherwise; a channel saved before 1.1 has its own (`false`). On the workspace's settings the channel keeps none of its own (no key, password or From). The install's own email settings are never used for notifications: with no workspace settings the send fails with "this workspace has no email settings of its own; add a Resend key in Settings → API keys, or give this channel its own email settings".
- **Private and internal addresses**: a destination a person typed (webhook URLs, Gotify and ntfy servers, the SMTP server) is looked up before saving and before every send; one that resolves to a loopback, private, link-local or reserved address is refused unless an instance administrator saved the channel. A failed answer from a typed address is reported by status only.
- **Secrets** (tokens, passwords, keys, provider webhook URLs, custom headers) are sealed with the install key (context `notification-channel:<id>`), never returned, and kept when left blank on edit. Changing where a channel sends (a destination field: SMTP server and port, Gotify and ntfy server and topic, Telegram chat, a custom webhook's URL) needs its saved secrets entered again.
- Failure reasons name the provider's answer ("Slack answered 404: no_team", "couldn't reach 10.0.0.9:8080 (no answer within 10 seconds)") and never carry a secret: any saved secret value in a reason is cut out.

## Events (spec 15.3)

| Event key | Short label | Written by | Payload (names and results only) |
| --- | --- | --- | --- |
| `deploy.succeeded` | Deploys | `deploys/queue.ts` → `notifications/emit.ts` | `{ deploymentId, service, project, environment, commit, address, finishedAt }` |
| `deploy.failed` | Failed deploys | same | `{ deploymentId, service, project, environment, error (the engine's failure line), finishedAt }`; the message links to `<console>/<workspace>/dashboard/deployments/<id>` |
| `backup.database`, `backup.volume` | Database backups, Volume backups | `backups/events.ts` ([backups.md](backups.md)) | |
| `server.docker-cleanup` | Docker cleanup | `server-setup/cleanup.ts` | `{ server, freedBytes, freedText, localDate, ranAt, note? }` (`note`: "Update the runner so cleanup keeps versions for rollback." when an older runner pruned them, spec 33.2a; the summary ends with it) |
| `server.alert` | Server alerts | `monitoring/alerts.ts` ([monitoring.md](monitoring.md)) | `{ server, metric, value, threshold, at, test }` |
| `nearzero.restart` | Nearzero restarts | `main.ts` at start (`recordStart`), first workspace only | `{ version, startedAt, after: "stop" \| "crash" }` (a clean stop is recorded by `recordStop`) |

Every event has a dedupe key (for example `deploy:<id>:failed`), so a retried job never writes it twice. Messages never include secrets or variable values.

## Delivery

- **The dispatcher** (`startNotificationDispatcher`, started by `main.ts`) runs a pass every 2 seconds and at once after an event is recorded in this process. A pass turns new outbox rows into one `notification_delivery` per subscribed channel whose person may see the event (unique on event and channel: each event is sent once per channel), marks the outbox row `delivered_at` (fanned out), then claims due deliveries with `FOR UPDATE SKIP LOCKED` and a 2-minute lease and sends them, 10 seconds at most each. Each is checked against its channel's person again as it goes out; one they may no longer see is dropped, never sent.
- **Retries**: a failed delivery is retried 3 times, after 15 seconds, 1 minute and 4 minutes, then marked failed. Every failure sets the channel's "Last delivery failed: <reason>"; the next success clears it.
- Delivered events and finished deliveries are kept 30 days.

## Code map

`apps/control/src/notifications/`: `tables.ts`, `outbox.ts` (`recordEvent`), `emit.ts` (deploy and restart events), `messages.ts`, `senders.ts` (the 12 types), `smtp.ts`, `transport.ts` (outbound settings; tests point it at fakes), `channels.ts`, `audience.ts` (who a channel sends for), `test-limit.ts` (test messages per person), `dispatcher.ts`, `routes.ts`; `members/stopped.ts` (what stops when a person leaves). Migrations 0503, 0781, 0985. Console: `src/pages/[workspace]/dashboard/settings/channels.astro`, `src/components/notifications/ChannelDialogs.astro`, `src/client/channels.ts`, the bell's stopped notices (`src/components/shell/Bell.astro`, `src/lib/stopped.ts`). Tests: `packages/shared/test/notifications.test.ts`, `apps/control/test/notifications.test.ts` (all 12 types against local fake HTTP and SMTP servers, retries, deploy, restart and alert events), `apps/control/test/notification-audience.test.ts` (what reaches a member's, an admin's and an owner's channel; migration 0985; what changes a channel's person; backup destinations), `apps/control/test/notification-test-limit.test.ts`, `apps/control/test/person-left.test.ts`, `apps/control/test/support/fake-notifiers.ts`, `apps/console/test/person-left.test.ts`, `apps/console/e2e/m10.e2e.ts`.
