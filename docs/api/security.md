# Company sign-in and audit log API (spec 49)

Two-factor rules, single sign-on (OpenID Connect and SAML), SCIM, sessions, the audit log and the access report. The code is in `apps/control/src/company-sign-in` and `apps/control/src/audit`; words, limits and domain rules are in `packages/shared/src/company-sign-in.ts`.

Conventions (errors, JSON bodies, the session cookie, `Cache-Control: no-store`) are those of [`identity.md`](identity.md). SCIM has its own, below.

**Who may do what.** `security.manage` and `audit.see` belong to owners and admins and are never given to members. Changing single sign-on and SCIM needs `sso.manage`, and session length and audit retention need `install-security.manage`: an instance administrator who is an owner or admin of the workspace. Everyone else gets the standard refusal (403).

**A workspace's rules.** When a workspace requires two-factor or single sign-on, every request that acts in it answers 403 with `two_factor_required` or `sso_required` until the person meets the rule, and the console opens `/secure-account`. A session that came through a turned-on single sign-on connection meets the two-factor rule. The owner can always use a password.

## Sign-in & security settings

| Endpoint | Request | Response |
| --- | --- | --- |
| `GET /workspace/security` | | `{ twoFactor: { required, covered, total, without: [{ id, name, email, isYou }], youAreCovered }, sessions: { hours, canChange } }` |
| `PUT /workspace/security/two-factor` | `{ required }` | `{ twoFactor, message }`. Refused until the person asking has two-factor on themselves. |
| `PUT /workspace/security/sessions` | `{ hours }`: 12, 24, 168 or 720 | `{ hours, ended, message }`. For the whole install, at once: sessions idle for longer end. |
| `GET /workspace/security/access-report` | | A CSV, one row per member and pending invitation (spec 49.8). Audited. |

## Single sign-on

| Endpoint | Request | Response |
| --- | --- | --- |
| `GET /workspace/security/sso` | | `SsoView` (below) |
| `PUT /workspace/security/sso` | `{ kind: "oidc" \| "saml", name, domains: string[], addPeople, newRole: "admin" \| "member", newCustomRoleId?, policyIds }` with, for OpenID Connect, `{ issuer, clientId, clientSecret? }`; for SAML, `{ metadata }` or `{ entityId, signInUrl, certificates }` | `SsoView` with `message`. `issuer` is taken the way people paste it (without https://, with `/.well-known/openid-configuration`, a Microsoft tenant ID alone); the view returns the one that was found. It, or the metadata, is read and checked first. A `clientSecret` left out keeps the saved one for the same issuer; SAML fields left out keep the saved provider. A new connection is off. Another kind, issuer or entity ID turns it off, makes it optional, and clears its people, its test and SCIM. |
| `DELETE /workspace/security/sso` | | `{ message }`. Removes it with SCIM; people without a password can't sign in until they set one. |
| `POST /workspace/security/sso/test` | | `{ url }`: open it in the browser. Until the provider sends the browser back, `connection.testStartedAt` holds when it began. The answer comes back to the settings page as `connection.lastTest`; nobody is signed in or added. |
| `PUT /workspace/security/sso/enabled` | `{ enabled }` | `SsoView` with `message`. Off also makes it optional. |
| `PUT /workspace/security/sso/required` | `{ required }` | `SsoView` with `message`. Needs a session that came through the connection. |

```ts
interface SsoView {
  canChange: boolean;
  address: string | null;       // null until the console has an https address (or localhost)
  redirectUrl: string | null;   // OpenID Connect
  acsUrl: string | null;        // SAML
  entityId: string | null;      // SAML, also the metadata address
  scimUrl: string | null;
  required: boolean;
  youCameThroughIt: boolean;
  connection: {
    id: string;
    kind: "oidc" | "saml";
    name: string;
    enabled: boolean;
    domains: string[];
    issuer: string | null;
    clientId: string | null;    // the client secret is never returned
    idpEntityId: string | null;
    signInUrl: string | null;
    certificates: { subject: string; validTo: string; expired: boolean; fingerprint: string }[];
    addPeople: boolean;
    newRole: "admin" | "member";
    newCustomRole: { id: string; name: string } | null; // one of the workspace's own (spec 51.9)
    policies: { id: string; name: string }[];
    lastTest: { ok: boolean; at: string; message: string } | null; // null again after a change to the client, secret, sign-in address or certificates
    testStartedAt: string | null; // a test that hasn't come back
    lastProblem: { message: string; at: string } | null;
    people: number;
    withoutPassword: number;
    scim: { on: boolean; createdAt: string | null; lastUsedAt: string | null; people: number };
  } | null;
}
```

### What browsers and identity providers open

These need no session. Except for `options`, `find` and the metadata, they always answer with a redirect. A sign-in that fails goes to `/sign-in`, which shows one sentence once (the `nz_sso_note` cookie, 60 seconds); the full reason is in the audit log and in `connection.lastProblem`.

| Endpoint | What it does |
| --- | --- |
| `GET /sso/options` | What the sign-in page shows: `{ choice: "none" }`, `{ choice: "one", name, url }` or `{ choice: "by-email" }` |
| `POST /sso/find` `{ email }` | `{ name, url }` for the address's domain, or 404 "Single sign-on isn't set up for <domain>." It never says whether an account exists. |
| `GET /sso/start?connection&next&email` | Starts a sign-in and goes to the provider. `next` is a path on this console. |
| `GET /sso/oidc/callback` | The redirect URL to give an OpenID Connect provider |
| `GET /sso/saml/<workspace id>/metadata` | The metadata to give a SAML provider; its address is the entity ID |
| `POST /sso/saml/<workspace id>/acs` | The ACS URL to give a SAML provider (HTTP-POST binding) |
| `GET /sso/saml/finish` | Finishes a SAML sign-in in the browser that started it |

## SCIM 2.0

| Endpoint | Request | Response |
| --- | --- | --- |
| `POST /workspace/security/scim/token` | | `{ token, url, message }`. The token is shown once; a new one replaces the last at once. |
| `DELETE /workspace/security/scim` | | `{ message }`. The token and the list of managed people go; everyone stays in the workspace. |

Identity providers use `<console>/api/v1/scim/v2` with `Authorization: Bearer <token>`. Every endpoint needs the token, discovery too. Answers and errors follow RFC 7644 (`application/scim+json`).

- `ServiceProviderConfig`, `ResourceTypes`, `Schemas`.
- `Users`: list (`userName eq`, `externalId eq`, `emails.value eq`; `startIndex`, `count`), create, read, replace, patch and delete.
- `active` is whether the person is in the workspace. Setting it to false, or deleting the user, takes them out and signs them out everywhere; their account and what they made stay. Setting it to true adds them again with the connection's role and policies.
- A person SCIM turned off can't come back by signing in; the provider or an invitation brings them back.
- An address changes only to one at the connection's domains that no other account uses. The owner can't be turned off or deleted (403).
- Groups aren't supported: `GET /Groups` answers an empty list so providers that ask don't stop, and any other call for groups answers 501.

## Sessions and two-factor of an account

| Endpoint | Request | Response |
| --- | --- | --- |
| `GET /me/sessions` | | `{ sessions }`: browser, address, how it signed in, when it was last used, and which is this one |
| `DELETE /me/sessions/:id` | | `{ ended: true, message }` |
| `POST /me/sessions/end-others` | | `{ ended, message }` |
| `POST /workspace/members/:personId/reset-two-factor` | `{ password }`: the administrator's own, when they have one | `{ reset: true, sessionsEnded, message }`. Instance administrators only. Turns two-factor off for that account and signs it out. |

Turning two-factor on and off is in [`identity.md`](identity.md). It can't be turned off while a workspace of the person requires it.

## Audit log

| Endpoint | Request | Response |
| --- | --- | --- |
| `GET /audit-events` | Query: `who` (a person's id), `area`, `from` and `to` (`2026-12-24`), `tz` (the reader's time zone for those days), `q`, and `before` or `after` (an event's id) for the next or previous 50 | `{ events, older, newer, people, areas: [{ key, label }], retention: { days, canChange } }`; `older` and `newer` are the ids for the next and previous page, or null |
| `GET /audit-events/export` | The same filters, and `format`: `csv` or `jsonl` | The file, up to 100,000 events. Audited as `audit.exported`. |
| `GET /audit-events/retention?days=` | 90, 180, 365 or 730 | `{ days, removes }`: how many events a shorter time would remove |
| `PUT /audit-events/retention` | `{ days }` | `{ days, message }`. For the whole install. |

An event is `{ id, at, action, title, summary, area, areaLabel, actor: { kind, personId, name, email }, target, address, details: [{ label, value }] }`. Details whose names look like secrets are recorded as "[redacted]". A workspace's log holds its own events and its people's sign-ins and account changes; instance administrators in the first workspace also see the install's own. No endpoint changes or deletes an event. `sudo nearzero audit` prints all of them on the server.
