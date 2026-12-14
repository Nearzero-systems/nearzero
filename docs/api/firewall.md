# Firewall API (spec 37.2, 37.3)

Infrastructure → Firewall: each server's firewall, kept in Nearzero as what the server runs (**published**) and a **draft**, and applied by the server's runner to its router as `nearzero-firewall.yml` ([`docs/runner-protocol.md`](../runner-protocol.md), `router-firewall.apply`). Schemas are in `packages/shared/src/router-firewall.ts`.

Conventions (errors, JSON bodies, the session cookie, `Cache-Control: no-store`) are those of [`identity.md`](identity.md). Wherever a path takes `:id`, a server id works, and so does `host` for the Nearzero host.

**Who may do what.** Whoever may see the server reads its firewall (the host: instance administrators). Changing it needs **Add and remove servers** on that server (spec 32.11). Someone who may see the server but not manage it reads the rules with only the domains of apps they may see (spec 32.23a).

## Shapes

```ts
interface FirewallAddress { value: string; note: string }   // an address or a range, IPv4 or IPv6

interface FirewallRule {
  id: string;                   // lowercase letters, digits and hyphens, at most 40
  kind: "blocked-addresses" | "blocked-countries" | "ip-address" | "allow-only"
      | "scanner-paths" | "rate-limit" | "at-once";
  name: string;
  on: boolean;
  domains: string[];            // [] = every app domain on the server (allow-only needs some)
  addresses: FirewallAddress[]; // allow-only
  answer: 403 | 404;            // allow-only: what everyone else gets
  paths: string[];              // scanner-paths
  perSecond: number; burst: number; atOnce: number; // rate-limit, requests-at-once
  countries: string[];          // blocked-countries (not available yet: always off)
}

interface FirewallConfig {
  rules: FirewallRule[];
  blocked: FirewallAddress[];   // refused with 403 while the blocked-addresses rule is on
  allowed: FirewallAddress[];   // skip blocked addresses, the limits and strict mode
  source: { kind: "connection" | "cloudflare" | "proxy"; ranges: string[] }; // ranges: proxy only
  strict: { perSecond: number; atOnce: number; minutes: 15 | 60 | 360 | 1440 };
  defaults: { perSecond: number; burst: number; atOnce: number };
}

interface FirewallView {
  target: string;               // the server's id, or "host"
  canEdit: boolean;
  published: FirewallConfig;    // what the server runs (the default until someone publishes)
  draft: FirewallConfig | null; // null when there are no unpublished changes
  revision: number;             // sent back with every change
  publishedAt: string | null; publishedBy: string | null;
  draftSavedAt: string | null; draftSavedBy: string | null;
  strictUntil: string | null;   // while strict mode is on
  applying: boolean;            // published, and the runner hasn't confirmed it yet
  applyError: string | null;    // why it hasn't: offline, an older runner, the runner's error
  hiddenDomains: Record<string, number>; // by rule id: domains it covers this person may not
                                         // see (left out of `domains`); {} for managers
}
```

The default firewall has the built in "Requests to the IP address" rule (35.1) and Blocked addresses on, with empty lists, and every other rule off.

## Endpoints

| Method and path | Needs | Body → answer |
|---|---|---|
| `GET /servers/:id/firewall` | See the server | `{ firewall: FirewallView }` |
| `PUT /servers/:id/firewall/draft` | Add and remove servers on it | `{ revision, config: FirewallConfig }` → `{ firewall, message: "Saved. Publish to apply it on the server." }`. A config equal to the published one leaves no draft. Refused with 409 when `revision` isn't the current one ("Someone else changed this firewall meanwhile. Reload the page to see their changes."), and with 400 for what the router can't do: the built in rule off, Blocked countries on, an allow list without domains or addresses, a scanner path with spaces or quotes, the same address twice in a list, a proxy without ranges |
| `DELETE /servers/:id/firewall/draft` | Add and remove servers on it | `{ revision }` → `{ firewall, message: "Draft discarded." }` |
| `POST /servers/:id/firewall/publish` | Add and remove servers on it | `{ revision }` → `{ firewall, restarting, message }`. The draft becomes what the server runs and is sent to its runner; the answer comes once the runner applied it, or says why it didn't ("Published. The server is offline: its router gets it when it connects."). When where addresses come from changed (`restarting: true`), the router restarts and the answer doesn't wait for it: on the Nearzero host the router carries this very request. 400 when there is no draft. Audited as `firewall.published` with what changed. A change to where addresses come from restarts the server's router for a few seconds |
| `POST /servers/:id/firewall/strict` | Add and remove servers on it | `{ minutes: 15 \| 60 \| 360 \| 1440 \| null }` → `{ firewall, message: "Strict mode is on." \| "Strict mode is off." }`. Applies at once, without Publish, with the limits under Settings; the runner turns it off at `strictUntil` by itself. Audited as `firewall.strict-on` and `firewall.strict-off` |

A runner that connects is sent its server's published firewall (if it was ever published). Removing a server removes its firewall.
