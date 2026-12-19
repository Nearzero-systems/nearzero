# Pull request previews API

An application built from a connected Git repository (GitHub, GitLab, Gitea or Bitbucket, 16) can get its own deploy for every open pull request to its base branches, at its own HTTPS address, with the app's variables and none of its data, removed when the pull request closes. Implements spec 33.1.

Conventions (errors, cookies, `Cache-Control: no-store`) are those of [identity.md](identity.md); deploys, deployment records and their logs are those of [deploys.md](deploys.md). Request schemas are in `packages/shared/src/previews.ts` (zod); the words and pure rules (settings, states, labels, the limit note) are in `packages/shared/src/preview-rules.ts`, also exported from `@nearzero/shared/browser`.

## Who may do what

| Action | Needs |
| --- | --- |
| See an app's previews, a preview's deployments and logs | Access to the app (`service.see`; logs as 11.4) |
| Turn previews on or off, change their settings, Redeploy, Remove | Deploy rights on the app (`service.deploy`) |

A preview's own service has its app's grants (`AccessTarget.previewOf`): whoever may see or deploy the app may see or deploy its previews, and nobody else.

## Shapes

```ts
interface PreviewSettings {          // the app's settings.previews
  enabled: boolean;                  // off by default
  baseBranches: string[];            // empty: the app's own branch; at most 10
  limit: number;                     // most previews at once, 1–10, default 3
  forks: boolean;                    // build pull requests from forks; off by default
  notShared: string[];               // variable names, and file mounts' container paths, a preview never gets
}

type PreviewState = "waiting" | "building" | "ready" | "failed" | "not_built" | "removed";
// Labels (PREVIEW_STATE_LABELS): Waiting, Building, Ready, Failed, Not built, Removed.

interface PreviewView {
  number: number; title: string; state: PreviewState;
  note: string | null;               // why it isn't built, where it waits, why it failed or was removed
  headBranch: string; baseBranch: string; commit: string; author: string; url: string | null;
  fromFork: boolean;
  hostname: string | null;           // pr-42-web.<the parent of the server's automatic hostnames>, while it has one
  serviceId: string | null;          // the preview's service while it exists
  openedAt: string; updatedAt: string; closedAt: string | null;
  place: number | null;              // its place in line while it waits (1 is next)
  lastDeployment: { id: string; status: string; createdAt: string; startedAt: string | null; finishedAt: string | null; error: string | null } | null;
  screenshot: { takenAt: string; width: number; height: number } | null;  // the preview service's newest screenshot
                                     // (screenshots.md), image at GET /services/<serviceId>/screenshot?v=<takenAt>
  // `note` and `lastDeployment.error` name the app's server only for people who can see it (32.11).
}

interface PreviewsResponse {
  settings: PreviewSettings;
  appBranch: string | null;          // the app's branch, the default base
  available: boolean; reason: string | null;   // why previews can't be turned on, when they can't
  canManage: boolean;                // deploy rights on the app
  notice: string | null;             // after saving: a webhook that couldn't be updated
  open: PreviewView[];               // open pull requests, in the order they opened
  closed: PreviewView[];             // the last 10 closed ones, newest first, and ?number=<n>'s
}
```

## Endpoints

- `GET /services/:id/previews` answers `PreviewsResponse`. With `?number=42`, `closed` also holds pull request #42 when it closed before the last 10, for its own page. An app that can't have previews answers `available: false` with the reason: "Only applications have pull request previews.", or, for one that doesn't build through a connected account (a Git URL, an image, an upload), "Previews work for apps that build from a repository through a connected GitHub, GitLab, Bitbucket or Gitea account."
- `PUT /services/:id/previews` (deploy rights) takes `PreviewSettings` and answers `PreviewsResponse`. Turning previews on for a GitLab, Gitea or Bitbucket app registers its webhook again so it also sends pull request events; when that fails, `notice` says so and what to do. A webhook added by hand is left as it is (registering it again would change its secret): `notice` names the pull request events to tick on it. Later saves leave the webhook alone. The console shows `notice` in a toast that stays until closed. Every open pull request is checked again: turning them off, or changing the base branches, removes the previews that no longer qualify, and turning them back on (or a base branch added again) puts those pull requests back in line without a push (one removed with Remove stays removed until a push); turning `forks` on lets a fork's pull request wait for a slot, and turning it off takes a fork's preview down ("Not built"); changing `notShared` or the limit applies to the next deploy and lets waiting pull requests in. A preview service a removal gave up on is queued for removal again. 409 when previews aren't available. Audit: `service.previews-changed`.
- `POST /services/:id/previews/:number/redeploy` (deploy rights) deploys the pull request's newest known commit again, starting a preview if it has none and there is a free slot. 404 "This pull request has no open preview."; 409 when it no longer qualifies (the note says why), when every slot is taken, or while its previous preview is still being removed. Audit: `service.preview-redeployed`.
- `POST /services/:id/previews/:number/remove` (deploy rights) removes the preview's container, address and volumes; the pull request stays open with the note "Removed in Nearzero. A push to the pull request deploys it again." It works after the app lost its connected repository too. Audit: `service.preview-removed`.
- A preview's deploys are listed on Deployments ("Preview #42") and can be cancelled there, which sets the preview's state; Redeploy and Rollback are refused there (409) and offered only on the Previews tab. Any other deploy of a preview's service (Deploy, Reload, an API call with its id) is refused with 409 "A pull request preview is redeployed from its app's Previews tab, or by a push to the pull request." Each deploy of a preview takes the app's settings and file mounts as they are then, so a build change or a file marked `notShared` since applies at its next push.

## Pull request events

- **GitHub**: the GitHub App sends `pull_request` to `POST /api/v1/webhooks/github/:providerId`, checked and de-duplicated like `push` (git-providers.md). The App asks for `pull_requests: write` and the `pull_request` event.
- **GitLab, Gitea, Bitbucket**: the service's own webhook (deploy webhook URL, signed as for pushes). Registering it asks for merge request events (GitLab), `pull_request` and `pull_request_sync` (Gitea), or `pullrequest:created`, `updated`, `fulfilled` and `rejected` (Bitbucket). `git_service_hook.pull_requests` records that a hook asks for them; a push-only hook is registered again when previews are turned on.
- Opened, reopened, a push (synchronize), an edit (title or base branch) and closed or merged are handled; other actions are answered and ignored. Events are applied under one lock per app, in order, and ignored while the app is being deleted. An event older than the last one applied, by the time the host says it changed the pull request, changes nothing; one with the commit the preview is already building or running deploys nothing. Events that get no preview (previews off, a base branch without them) still keep the pull request's commit and base, so turning previews on builds the newest commit. The repository is matched by the host's id, so a renamed repository is still the same one.
- A preview taken down because the app builds another repository, or none, comes back with its pull request's next push, never by itself: its pull request may have closed unheard meanwhile. Its comment says "This app now builds another repository." on the pull request's own repository.
- Only opened or reopened brings back a pull request Nearzero saw close. Any other event about a closed or merged pull request (a late delivery, an edit after merging) closes its preview if one is still open, and is otherwise ignored.

## What happens

- **A new pull request to a base branch** gets a preview service (hidden from service lists, the Agent's lookups and every page but the Previews tab) on the app's server, and a deploy with trigger `preview`, title `#42 <title>`, of the pull request's head commit. The runner fetches `refs/pull/42/head` (GitHub, Gitea) or `refs/merge-requests/42/head` (GitLab) when the branch isn't in the app's repository. Bitbucket keeps a fork's commits in the fork, so a Bitbucket fork's pull request is "Not built: Bitbucket keeps a fork's commits in the fork, where Nearzero can't fetch them."
- **What a preview runs**: the app's build and start settings at that commit; the app's variables (its own and the environment's shared ones) except `notShared`; no published ports; each volume mount as an empty volume of its own; no bind mounts and no volume shared from another app; file mounts kept except those whose container path is in `notShared` (their content isn't copied either); no autodeploy; one kept version. Health watch leaves previews alone: no replacements and no alerts.
- **Its address**: `pr-<n>-<app>.<parent>`, where the parent is the one the server's automatic hostnames use (10.1): a server whose apps get `<label>.nolimit.example.com` gives `pr-42-web.nolimit.example.com`, or `pr-42-web-2.…` when that name is taken. On the Nearzero host, whose parent every workspace shares, six random letters and digits follow: `pr-42-web-k3x9qa.…`. A label never passes 63 characters, the app's name is shortened first. With no platform domain there is no parent: the preview runs with no address and says "No address: this app's server has no automatic hostname, because Nearzero has no platform domain. The preview runs, but nothing routes to it."
- **The limit**: open previews holding a deploy count against `limit`. Past it, a pull request waits ("No preview: this app already has 3 open previews.") and gets one as soon as another closes, in the order they arrived.
- **Forks**: with `forks` off, "Not built: pull request from a fork." Forks, base branches, previews being on and the repository are checked again whenever a preview would start, and when the app's settings or source change.
- **Closed or merged**: the pull request lets go of its preview service at once (its slot is free, and reopening it gets a new service), and the container, hostname and volumes are removed by a `previews.remove` job (lane `delete`, retried with backoff). A reopened pull request whose old service is still being removed waits for it ("The previous preview of this pull request is still being removed. This one starts right after."). Its address is then retired on its server, and the router's certificate for it leaves at the router's next planned restart: see The certificate below.
- **The app's source**: changing its repository, disconnecting it or deleting its Git account removes its previews.
- **The comment**: one comment per pull request, edited in place: Building (with the address to come), Ready (address and commit), Failed (no build output: the log is on the Previews tab), Waiting (the limit note), Not built, Removed. GitHub writes it as the App; the other hosts with the connected token. A failure to write it is logged and never fails the preview.
- **Deployments**: a preview's deploys are on the Deployments page with "Preview #42" (`DeploymentView.preview: { appId, number }`), and link to the preview's page. They don't notify like the app's own deploys.
- **Screenshots**: a preview's live deploy gets a screenshot like any app's (spec 43, [screenshots.md](screenshots.md)), shown as `PreviewView.screenshot`; whoever sees the app sees it.
- **The app's deletion** (or its project's or environment's) removes its previews first.

## The Agent

`list_previews` (an app's previews and their state), `remove_preview` (deploy rights), and `turn_on_previews`, which asks the person to confirm ("Turn on" / "Cancel") before saving, and only for people with deploy rights.

## The certificate

The router (Traefik) keeps a certificate in its store, `acme.json`, after the last route using it is gone, and renews it. It has no way to delete one, and the store can only be edited while the router is stopped, which would be a short outage for every app on the server. So Nearzero never restarts the router for this; the certificate goes at the router's next planned restart:

- **The control plane** (`previews.remove`, and an app's deletion) sends the server's runner `certificates.retire` with the preview's address once the preview's service, its route included, is off the server. Only the address Nearzero gave the preview is sent, never another hostname. It is sent once and never fails the removal: a runner from 1.4.5 or before answers `unsupported`, and that, or a runner that can't be reached, is logged and the preview is removed all the same.
- **The runner** keeps the address in `retired-hostnames.json` in its state folder, which outlives runner restarts and upgrades. An address a route uses again (a reopened pull request can get its old address back) leaves the list, and its certificate stays.
- **At the router's next planned restart**, for a reason of the runner's own (a router found stopped and started again, a new router after an upgrade, a change to the certificate email, the request log or the Firewall's proxy, the store given to the router's user), the runner takes out of `acme.json`, while the router is stopped, each certificate whose names are all retired and that no route and no file the router reads still uses. Then it clears those names. The account and every other certificate stay as they were. Without a planned restart nothing happens.
- **The store** is written whole beside the old one with its mode and owner, and a container that runs once renames it over the old one, only while the old one is still the one read. If anything fails, the runner logs a warning, the store stays as it was, the names wait for the next restart, and the router starts all the same.

## Open

Until the router's next planned restart, a removed preview's certificate stays in the store and is renewed, which is short of 33.1's "Closing the pull request leaves no … certificate". That was decided: no restart just for this. An address whose runner was from 1.4.5 or before, or couldn't be reached when its preview was removed, isn't sent again, so its certificate stays.

## Code map

`apps/control/src/previews/`: `lifecycle.ts` (events, states, deploys, the limit, removal), `events.ts` (each host's pull request event), `comment.ts`, `routes.ts`. `apps/control/src/agent/catalog/previews.ts`. Migration 0998 (`pull_request_preview`, `service.preview_of` and `preview_number`, `deployment.preview_of` and `preview_number`, `git_service_hook.pull_requests`, trigger `preview`). Runner: `runner/src/sources/git.ts` (`ref`), `runner/src/domains/retired.ts` (retired addresses and their certificates; `certificates.retire`). Console: `src/components/previews/`, `src/lib/previews.ts`, `src/client/previews.ts`, the service page's Previews tab and `services/[service]/previews/[number].astro`, `src/styles/previews.css`. Tests: `apps/control/test/previews.test.ts`, `runner/test/retired-certificates.test.ts`.
