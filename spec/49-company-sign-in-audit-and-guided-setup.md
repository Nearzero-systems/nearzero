# 49. Company sign-in, the audit log and the guided setup

Decided 2026-12-24. Companies ask for the same few things before they let a tool near their servers: sign in with our own identity provider, make two-factor mandatory, take people out when they leave, and show us who did what. This spec adds them, and turns the owner's first run into a guided setup that also asks for the email key. It changes 04 (4.1, 4.3, 4.6, 4.7), 22 (22.4 rules 8 and 9), 27 (single sign-on) and 45 (45.2).

Nothing here is a paid edition: every install has all of it.

## 49.1 What it is and what it isn't

- **Single sign-on** with OpenID Connect or SAML 2.0, one connection per workspace.
- **SCIM 2.0** provisioning of people for the same connection.
- **Two-factor required** for a workspace, and a reset for someone who lost their phone.
- **Audit log**: a page, filters, export and a longer retention.
- **Access report**: who can reach the workspace, how they sign in and whether they use two-factor.
- **SOC 2** is a report an outside auditor writes about a company. Software can't have it or grant it. Nearzero gives a company the controls and the evidence such an audit asks for, and every text says it that way.

## 49.2 Settings → Sign-in & security

For owners and admins (`security.manage`, never for members). Sections, in this order:

1. **Two-factor sign-in**: "Require two-factor for everyone in <workspace>", with how many people have it on and the names of those who don't. Turning it on needs the person's own two-factor on first ("Turn on two-factor for your own account first, in Profile."). See 49.3.
2. **Single sign-on** (49.4) and, once it is set up, **SCIM provisioning** (49.6). Only an instance administrator who is an owner or admin of the workspace changes these: accounts belong to the whole install, so whoever connects an identity provider vouches for the addresses it sends. Others see the state and "Only this server's administrators can change single sign-on."
3. **Sessions** (instance administrators only): "Sign people out after no activity for" 12 hours, 1 day, 7 days (as before) or 30 days. Shortening it applies to every open session at once.
4. **Access report**: "Download access report", a CSV (49.8).

## 49.3 Two-factor

- **Required for a workspace**: the check is in the one place every workspace request passes (`workspaceActorFor`). Without two-factor the workspace refuses with "<Workspace> requires two-factor sign-in. Turn it on for your account to continue.", and the console opens `/secure-account` instead of the page asked for: password, QR code and a code, then the backup codes. Other workspaces of the person aren't affected. A session started through any turned-on single sign-on connection counts, because the identity provider asked for its own second factor, and signing in that way doesn't ask for the account's own code. Where a workspace requires both, single sign-on is asked for first. An instance administrator who doesn't meet the first workspace's rules has no instance powers in other workspaces until they do.
- Nobody whose workspace requires it can turn two-factor off: "<Workspace> requires two-factor sign-in, so it can't be turned off."
- **Reset**: Members → row menu → "Reset two-factor", for an instance administrator with the reach of Change role, after their own password. It turns two-factor off for that account, ends its sessions, is audited, and the person is told by email when the install can send it. On the server, `sudo nearzero reset-2fa` stays.
- **Where you're signed in** (Profile): each session's browser, address, how it signed in and when it was last used, with "Log out" per session and "Log out everywhere else".

## 49.4 Single sign-on

**Connecting.** A page of its own (`settings/security/single-sign-on`) in four parts: choose the provider (Okta, Microsoft Entra ID, Google Workspace or another) and OpenID Connect or SAML; copy what it needs (redirect URL, or ACS URL and entity ID, which is also the metadata address); paste what it gives back; say who gets in. The SAML addresses carry the workspace's id: `<console>/api/v1/sso/saml/<workspace id>/acs` and `/metadata`. It needs the console to have an address people reach over HTTPS (or localhost): "Give Nearzero its own address first, in Settings → Domain. Identity providers only send people back to an https address."
- *Name*: the word on the sign-in button ("Continue with Okta"), up to 40 characters.
- *Email domains*: one or more, starting with the domain of the administrator's own address. Only addresses at these domains can sign in with it. A domain belongs to one connection on an install; public mail domains (gmail.com and the like) are refused with "Use your company's own domain."
- *OpenID Connect*: issuer, client ID, client secret. The issuer goes by the provider's own word: "Okta address", "Directory (tenant) ID" for Microsoft, nothing to fill in for Google, "Issuer" for the rest. It is taken the way people paste it: without https://, with `/.well-known/openid-configuration` or a slash after it, Okta's `-admin` address, a Microsoft tenant ID alone or in any of its addresses. An address whose configuration names another issuer on the same host becomes that one. Saving reads `<issuer>/.well-known/openid-configuration` and refuses an issuer that doesn't answer or answers with another issuer.
- *SAML*: the identity provider's metadata XML, or its entity ID, sign-in URL and certificate(s) typed in.
- *New people*: "Add people the first time they sign in" (on by default), with the role (Member by default) and access policies they start with. Off, only people already in the workspace or invited to it get in.

A new connection is saved switched off.

**Testing.** "Save and test sign-in" saves and goes straight on to the provider's own sign-in; "Save" beside it only saves. The provider sends the administrator back to Sign-in & security, where the top of the single sign-on card says the one thing to do next, with its button:
- not tested yet: "Test sign-in";
- didn't come back (`test_started_at` without an answer): a provider that refuses the request shows its own error and sends nobody back, so the card names what to check, with the redirect address (or SAML's two addresses) to copy, "Edit" and "Test again". The browser's Back button lands here;
- failed: the reason, "Edit" and "Test again";
- worked and still off: who the provider said signed in, and "Turn on", which puts the button on the sign-in page.
A test only works at the address the provider sends people back to. Opened anywhere else, the setup page saves without testing and both pages link to that address. A test counts for the client ID, secret, sign-in address and certificates it ran with: changing one asks for a new test, a new name or domain doesn't.

**Changing it.** Names, domains and access apply as soon as they're saved. Another protocol, issuer or identity provider entity ID is another provider: the connection turns off and optional until it is tested again, and the people linked to it, SCIM's token and its list of people are cleared. A saved client secret is kept only for the same issuer. Turning the connection off, or removing it, also makes it optional.

**Required.** "Require single sign-on for <workspace>": members and admins whose session didn't come through the connection are refused and sent to `/secure-account` with its button. The owner can always use a password, so a broken identity provider never locks a company out. Turning it on needs a session that came through the connection, which proves it works.

**Sign-in page.** One connection turned on: a "Continue with <name>" button under the password form, after "or" (50.1). More than one: "Continue with single sign-on", which asks for the work email and picks the connection by its domain; an unknown domain says "Single sign-on isn't set up for <domain>." No answer says whether an account exists.

**Who the person is.** The provider's subject decides, not the address: `sso_identity` holds connection, subject and person. The address's domain is checked at every sign-in. `preferred_username` counts as the address only for Microsoft's own sign-in hosts. The first time, the address must be at one of the connection's domains, and:
- an account with that address is linked when it is a member of the workspace, is invited to it, or new people are allowed;
- a pending invitation for the address is accepted, with its role and policies;
- otherwise, with new people allowed, an account without a password is created, its address confirmed and its name taken from the provider;
- otherwise: "Your account isn't in <workspace> yet. Ask an owner or admin to invite you."
Someone SCIM turned off is refused. The limit of 100 members holds. Linking an account whose address nobody ever confirmed takes away its password, two-factor and sessions, since whoever made it may not own the address. A removed member's link goes with them; while "Add people" is on they can come back by signing in, unless SCIM manages them, and the Remove dialog says so. An invitation's page offers the workspace's own single sign-on when the invited address is at its domains.

**An account without a password** has no password card, two-factor card or email change in Profile, which say "You sign in with <name>."

**OpenID Connect rules.** Authorization code flow with PKCE (S256), state and nonce, each used once, 10 minutes. The ID token's signature is checked against the provider's keys (RS256, RS384, RS512, PS256, ES256, ES384), then issuer, audience, `azp`, expiry, issue time and nonce. `none` and HMAC are refused. Keys are read again once when a token names an unknown key. An address missing from the ID token is read from the userinfo endpoint, whose `sub` must match. `email_verified: false` is refused. Google's issuer also needs `hd` to be one of the domains, since any Google account can use it.

**SAML rules.** Service-provider started, Redirect binding out, POST binding back.
- The XML parser is Nearzero's own and strict: UTF-8, no document type, no processing instructions, no comments, no CDATA, only the five standard entities, 512 KB at most.
- Exactly one signature is accepted, on the Response or on its single Assertion, with exclusive canonicalization, the enveloped-signature transform and SHA-256 or better. The key comes from the saved certificates, never from the message.
- **Only signed bytes are read**: the element the signature covers is canonicalized, its digest and signature are checked, and the facts are taken from parsing those canonical bytes again. Whatever else the message holds can't be mistaken for them.
- Then issuer, status, destination, audience, recipient, `InResponseTo` and the validity times (3 minutes of clock difference allowed). Each request is answered once.
- Encrypted assertions and SHA-1 signatures are refused with a message that says what to change at the provider.
- A sign-in started at the provider (no request of ours) isn't accepted as it is: the browser starts a normal one for that connection.
- The provider's POST comes from another site, so it carries no cookie. It only leaves a one-time ticket; the browser then finishes with the cookie from the start, which ties the sign-in to the browser that began it.

The browser always comes back to `/sign-in`, which says what went wrong in plain words. The full reason is in the audit log and on the connection's card ("Last problem").

## 49.5 Error words

Shown on the sign-in page: "That sign-in took too long. Try again.", "Your identity provider didn't confirm the sign-in. Try again, or ask your administrator.", "Your account isn't in <workspace> yet. Ask an owner or admin to invite you.", "Your address isn't at a domain this sign-in accepts.", "Your account was turned off by your identity provider.", "Your address is linked to another account at your identity provider. Ask your administrator.", "<Workspace> has no place for another member. Ask an owner or admin.", "Single sign-on isn't available right now. Try again in a minute.", "Single sign-on is turned off.", "Too many sign-ins from your network. Try again in a few minutes."

## 49.6 SCIM

- Base address `<console>/api/v1/scim/v2`, one bearer token per workspace, shown once, kept hashed, replaced with "New token" and removed with "Turn off". It needs a saved connection, whose domains and "New people" role and policies it uses.
- Endpoints: `ServiceProviderConfig`, `ResourceTypes`, `Schemas`, and `Users` (list with `userName eq`, `externalId eq` and `emails.value eq` filters and paging, read, create, replace, patch, delete). Answers and errors follow RFC 7644.
- **Groups aren't read**: `ResourceTypes` doesn't list them, `GET /Groups` answers an empty list, since some providers stop without one, and any other call for groups answers 501.
- `active` is whether the person is in the workspace; nothing else is stored for it.
- Creating a user makes or links the account as 49.4 does and adds it to the workspace. A user who is already in the workspace is linked with the role they have.
- `active: false`, or deleting the user, takes the person out of the workspace at once: membership, policies and direct access go, and every session of the account ends. Their account and what they made stay. `active: true` adds them again with the starting role and policies.
- The owner can't be turned off or deleted by SCIM: 403, "The workspace owner can't be removed. Give this change to the owner."
- Name and address changes follow the provider; the old and the new address must both be at the connection's domains, and the new one free.
- "Turn off" deletes the token and the list of people SCIM manages. Everyone stays in the workspace.
- Every change is audited as the connection ("SCIM, Okta").

## 49.7 Audit log

Settings → **Audit log** (`audit.see`: owners and admins).
- It shows the workspace's events, and its people's sign-ins and account changes, which belong to no workspace. Instance administrators in the first workspace also see the install's own events (commands on the server, the console's address).
- Each row: when, who (a person, the Agent acting for a person, a command on the server, or SCIM), what in plain words ("Changed Lee's role from Member to Admin"), what it was done to, and the address it came from. Opening a row shows the recorded details; secrets were never recorded.
- Filters: who, area (Sign-in, People, Security, Projects and services, Deployments, Servers, Domains, Backups, Tasks, Agent, Settings), dates, and words. They are in the page's address, so a view can be shared. 50 rows a page.
- **Export**: what the filters show, as CSV or JSON Lines, up to 100,000 events. Exporting is itself recorded.
- **Kept for** 90 days, 180 days, 1 year or 2 years, for the install, by its administrators. Shortening it says how many events go.
- No screen or API changes or deletes an event. `sudo nearzero audit` still writes all of it out on the server.
- **Copies**: every event can also be sent to storage the workspace controls, an S3 compatible bucket or an HTTPS webhook ([52](52-audit-log-copies.md)).

## 49.8 Access report

A CSV with one row per member and pending invitation: name, email, role, access policies, direct access, two-factor, how they sign in (password, single sign-on, both), managed by SCIM, joined, last active. For the access reviews companies do every quarter.

## 49.9 The guided setup

Replaces 45.2's three steps for the owner. The frame and the picture on the right stay. The top row says "Setting up <workspace>" and "Step N of M", with one bar per step. Each step after the first has one main button and "Skip for now".

1. **Workspace** (required): your name and the workspace's name.
2. **Email**: Resend or SMTP, with the same fields as Members: the Resend key (with where to get one) or the server's details, the address to send from, "Save and send a test". Its answer shows on the page, with Continue and "Change it". When the test fails the form stays, with the reason. Not asked when the server already has email settings.
3. **Team**: up to 10 addresses, and "Send invitations". Without email the step says so, links back to it, and the button reads "Make invitation links": each person's link is shown to copy.
4. **Agent**: the AI provider (a list) and its key, checked with the provider when saved. Everything but the Agent works without it.
5. **Protect**: two-factor for the owner's account: password, code, backup codes, as on `/secure-account`.
6. **Address** (instance administrators whose console has none): as in 45.2.
7. **Ready**: what is set up and what was skipped, each skipped one with "Set up", which opens its step; then "Add your first server" and "Open Nearzero", which both end the setup. The welcome email goes out then.

A step the person can't use isn't shown or counted. Steps already passed can be opened and sent again, with the browser's Back too; that moves nothing. A step ahead goes to the current one. The step is kept on the account, so closing the browser goes on where it stopped. An account in the middle of the old steps continues at "Team".

Invited members still have one step, their name, then 49.3's page when their workspace requires two-factor.

## 49.10 Acceptance

- With two-factor required, a member without it gets nothing from any workspace endpoint, by page or by API, until it is on; the same person's other workspace works.
- With single sign-on required, a password session of an admin is refused and the owner's isn't.
- A SAML response whose signature is valid but covers another element, or that holds a second assertion, never signs anyone in. Canonicalization matches libxml2's on every test document.
- A state, a nonce, a SAML request and a ticket each work once, and only in the browser that started.
- SCIM `active: false` ends access within the same request.
- The audit page never shows another workspace's events.
- A fresh owner can click "Skip for now" through every optional step and land on Ready.
