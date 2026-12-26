# 52. Copies of the audit log in storage you control (2026-12-26)

The owner's request: "allow people to store audit logs to their S3 and all in console, S3 and R2 and other methods to store logs there in console". A company's security team wants the audit log ([49](49-company-sign-in-audit-and-guided-setup.md) 49.7) kept outside Nearzero as well, where they decide who reads it and how long it stays.

## 52.1 What a copy is

- A **copy** sends every event of the workspace's audit log to one place outside Nearzero, and keeps sending as new events are recorded. A workspace has up to 5.
- A copy carries exactly what the audit log page shows the workspace: its own events and its people's sign-ins and account changes. In the first workspace it also carries the install's own events.
- Each event is one line of JSON with the fields of the page's JSON Lines export: `id`, `at`, `action`, `title`, `summary`, `area`, `areaLabel`, `actor`, `target`, `address` and `details`. Details whose names look like secrets read "[redacted]", as they do everywhere else.
- A new copy starts with the oldest event still kept, so the outside store gets the whole history, then follows the log.
- A copy follows the log in the order events were recorded, and never goes back. When someone joins the workspace, the audit log page also shows their earlier sign-ins and account changes; a copy sends that person's events from the time they joined.
- Copies never delete an event, and they don't change how long Nearzero keeps events (49.7). An event that left Nearzero before a copy was added isn't sent.
- Nothing is sent to Nearzero, the company. A copy goes from the server Nearzero runs on straight to the address the workspace gave.

## 52.2 Two kinds

**S3 compatible storage.** The copy goes to one of the workspace's backup destinations ([17](17-backup-destinations.md)), so the keys of a bucket are kept in one place: Amazon S3, Cloudflare R2, DigitalOcean Spaces, Wasabi, Scaleway, Akamai, MinIO and any other S3 compatible store. The person picks a destination and a folder (`audit-log` unless they change it).

- Events are written as gzip files of JSON Lines, named by the day of their events (UTC) and their first and last ids: `audit-log/2026/12/26/000000001042-000000001310.jsonl.gz`. One file never holds events of two days. Ids are padded to 12 digits so files list in order.
- A file is written once and never changed. Sending again after a failure can write events a second time under another name. Whoever reads the files tells events apart by `id`.
- The upload is made by the control plane itself with a signed request (AWS Signature Version 4), not by a server's runner, so a copy works with no server connected. Each upload carries its `Content-MD5`, which a bucket with Object Lock asks for.
- When a store refuses an upload, only the start of its answer is read (4,000 bytes), enough for its error code. An answer that never ends can't hold a copy up.
- A destination that a copy goes to can't be deleted. The refusal says to remove the copy or point it at another destination first.

**HTTPS webhook.** For a SIEM or a log collector. Nearzero sends a `POST` to the address with up to 500 events, one per line, as `application/x-ndjson`.

- The address starts with `https://`. It holds no user name or password.
- Every request is signed. `X-Nearzero-Timestamp` is the time in seconds, and `X-Nearzero-Signature` is `sha256=` and the HMAC SHA-256, in hex, of the timestamp, a dot and the body, with the copy's signing secret. Nearzero makes the secret, shows it once when the copy is added, and stores it encrypted. A new one can be made at any time, and the old one stops being used at once.
- `X-Nearzero-Delivery` names the request (the copy and the first and last event ids), so a receiver can drop one it already has. `X-Nearzero-Events` is how many lines the body has.
- One extra header can be given, written as `Name: value`, for a collector that asks for a token of its own (`Authorization: Splunk ...`, `DD-API-KEY: ...`). It is stored encrypted and never shown again. A character a header can't carry (anything past U+00FF, a long dash pasted from a document for one) is refused when the copy is saved, with the character named.
- Any answer from 200 to 299 means the events arrived. A redirect is a failure, since it could lead to an address nobody checked.

## 52.3 Sending

- New events are sent about every five minutes, oldest first, from a place kept for each copy.
- A go with no copy due does nothing: it reads no events and takes no lock, so an install without copies pays nothing for them.
- Events are sent only up to a point where nothing is still being written. An event that is saved a moment after a later one is therefore never passed over. Nearzero finds that point without making anyone wait: when events are being written every time it looks, for two seconds, it leaves the sending for the next time.
- Delivery is **at least once**. The place moves forward only after the store or the receiver accepted the events.
- A failure is tried again after 5 minutes, then 15, 30 and 60, and every hour after that. Nothing is dropped while a copy fails: when it works again it continues where it stopped, as long as the events are still kept.
- A copy that is changed or removed while it is being sent stops at once. Nothing more goes to the place it had, no failure is recorded for it, and a changed copy goes on from the same place with what it says now. Copies due at the same time are each looked at again before their turn.
- A copy with nothing new of its own (other workspaces were busy, this one wasn't) still moves its place forward, so the same quiet stretch isn't read again every five minutes.
- A history is sent in a row without waiting for the next five minutes: up to 100,000 events to storage or 10,000 to a webhook in one go, then the next go starts at once.
- Requests are made as the notification channels make theirs ([15](15-notifications.md), 23.9): the name is looked up, the request goes to the address that was checked, and redirects aren't followed. A private or internal address is reached only because an administrator of this server chose it.
- Keys, signing secrets and extra headers never appear in a log line, an error or the audit log. An error names the host and the status, never the body of the answer.

## 52.4 Where it is in the console

**Settings → Audit log**, in one closed section under the events, **Copies**. The Export menu has a third line, "Keep a copy in your own storage", that opens it.

- Each copy is one row: its name, where it goes, and its state. The state is "Waiting for the first send", or the last successful send and how many events were sent, or, in red, what went wrong and since when.
- **Add a copy** opens one dialog: a name, where it goes (storage or webhook), then the fields of that kind. With no backup destination yet, the storage choice says so and links to Settings → Backups.
- After a webhook copy is added, its signing secret is shown once with a Copy button.
- Each row has **Send a test**, **Edit** and **Remove**, for the people who can change copies.
- **Send a test** sends one line right away and says in a toast whether it arrived. To storage it writes `nearzero-test.jsonl.gz` in the copy's folder, the same file each time. A test that works also makes a failing copy try again at once.
- **Edit** changes the name, the destination and folder, or the address and extra header. A copy keeps its kind and its place: to send the whole history somewhere new, add a new copy. An empty extra header keeps the saved one, and a copy that has one shows **Remove the saved header**, a tick that takes it away.
- A dialog opens without what the last try said: an error from an earlier Remove or Edit isn't shown again.
- Up to 5 copies: at the limit Add a copy is off, and the ⓘ beside it says why.
- The store or the receiver has 30 seconds to answer a test, and the console waits for that answer (45 seconds), so the toast says what happened and never that the console gave up first. The page is loaded again afterwards only when no dialog is open, so a secret being shown is never lost, and the keyboard stays on the button that was used.
- A webhook copy's Edit dialog has **New secret**. It asks first, since the secret in use stops working at once, then shows the new one once.
- **Remove** stops the sending. What is already stored stays where it is.
- The section opens by itself when a copy is failing. What went wrong is red text in the copy's row, with no box of its own.
- What copies are for is behind the section's ⓘ. The page itself carries no explanation.
- The audit log is still shown when the copies can't be read.

## 52.5 Who

- Everyone who can read the audit log (owners and admins, `audit.see`) sees the copies and their state.
- Adding, changing, testing and removing a copy, and making a new secret, are for the people who can change how long audit events are kept: this server's administrators (`install-security.manage`). The server checks it on every request.
- A storage copy goes wherever its backup destination points. So changing where a destination with a copy points (its provider, endpoint, bucket, region or keys) is for the same people, whoever else may manage destinations ([17](17-backup-destinations.md), 32.23a). Its name can still be changed by anyone who manages it. Otherwise the right to manage a destination would be a way to read the audit log.
- The Agent has no capability for copies ([20](20-agent-capabilities.md) 20.14).

## 52.6 What the audit log records

In the Security area: a copy added, changed, tested (with whether it arrived), removed, and given a new secret, with who did it. A copy that starts failing is recorded once, by Nearzero itself, with the reason. Later tries of the same failure aren't recorded again, and the next failure after a success is.

## 52.7 API

`GET /audit-copies`, `POST /audit-copies`, `PATCH /audit-copies/{id}`, `POST /audit-copies/{id}/test`, `POST /audit-copies/{id}/secret` and `DELETE /audit-copies/{id}`, documented in [docs/api/security.md](../docs/api/security.md).

## 52.8 Tests

- Control: the signed upload against a store that checks the signature, and Amazon's own published example of a signed request; the webhook's signature, headers and body against a receiver; what each workspace's copy carries; the history, the place, retries and their spacing; the one audit event for a failure; who may do what, a destination's address included; a copy removed or changed in the middle of a go; a store whose error answer never ends; the `Content-MD5` of an upload against a store that checks it; that no secret is in an answer, an error or the audit log.
- Console: the words of each state, and one browser test of the section: adding both kinds, the secret shown once, a test, an edit and a removal.
