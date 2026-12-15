# 33. Owner's requests after 1.1.0-dev (2026-12-04)

The owner asked to bring back three things 1.0 left out: preview deployments for pull requests, rollbacks, and servers working together. On 2026-12-05 they added Analytics for every server (33.4). Each bullet is an acceptance line. Version: **1.2.0-dev**. It starts after 1.1.0-dev (32) is released, so 32 ships as planned. On 2026-12-11 the owner released rollbacks (33.2) as **1.2.0**, before the rest; the others follow in later 1.2 releases, and until each is released the website must not claim it.

This changes these earlier decisions:
- [27-dropped.md](27-dropped.md) no longer drops "Preview deployments for pull requests", "Rollbacks" or "Multi-server clusters". 33 replaces those lines.
- [25-open-decisions.md](25-open-decisions.md) D4, the Rollbacks row, is decided: build it, in 1.2.
- **D1.1 stands: no Docker Swarm.** The owner chose to get what multi-server Swarm gave (replicas, several servers per app, rolling updates) built on the runner and plain Docker Engine (33.3).

The look rules of 21 apply, phone width included (21.8, 32.9). Until 1.2.0-dev is released, the website must not claim any of this.

## 33.1 Preview deployments for pull requests

- **Turning it on.** An app built from a Git repository has a "Pull request previews" setting, off by default. It works with GitHub, GitLab, Bitbucket and Gitea (16). The settings are:
  - **Base branches**, the pull requests that get a preview. The default is the app's own branch.
  - **Most previews at once**, 1–10. The default is 3.
  - **Variables.** A preview gets a copy of the app's environment variables. Each variable can be marked "Not shared with previews", and secrets marked that way never reach a preview. Mounted secret files can be marked the same way.
- **Pull requests from forks are off by default.** A preview runs the pull request's code with the app's variables, so a pull request from a fork is built only when "Allow previews of pull requests from forks" is on. When it is off, the pull request shows "Not built: pull request from a fork."
- **What happens.**
  - Opening a pull request, or pushing to it, builds and deploys a preview on the app's server. The rollout rule of 6 applies.
  - The preview gets its own HTTPS address under the server's hostname: `pr-42-web.nolimit.example.com`.
  - Closing or merging the pull request removes the preview's container, address, certificate and volumes. Nothing of it stays on the server.
- **Feedback on the pull request.**
  - One comment on the pull request shows the preview's address and status (Building, Ready, Failed, Removed). It is updated in place, never one comment per push.
  - GitHub posts it through the app. The other hosts post it with the connected token.
  - When the limit is reached, the comment says "No preview: this app already has 3 open previews." The pull request gets one as soon as another closes.
- **Data stays apart.** Previews never copy or share a database or a volume of the app. A preview reaches a database only through the variables it is given.
- **In the console.**
  - An app's **Previews** tab lists its open previews: pull request number and title, branch, commit, status, address, author and last deploy. Each has Redeploy and Remove.
  - Preview deployments show on the Deployments page with the trigger "Preview #42" (11.1).
- **Access.** People who can deploy the app can turn previews on and manage them. Preview logs follow 11.4.
- **The Agent** can list an app's previews and their status, and remove one. It turns previews on only for people with deploy rights, after they confirm.
- **Acceptance.**
  - With previews on for a private GitHub repository, a new pull request gets a working HTTPS address and a comment on the pull request within one normal deploy time.
  - A push to the pull request updates the same preview and the same comment.
  - Closing the pull request leaves no container, hostname, certificate or volume of the preview on the server.
  - A pull request from a fork is not built while the setting is off.
- **Status (2026-12-16).** Built for 1.4.5 on branch `pr-previews`: all of the above, the API in docs/api/previews.md. A review then tightened it: only reopening brings back a closed pull request; forks, base branches and previews being on are checked again whenever a preview would start and when the app's settings or source change; a closed pull request lets go of its service at once, so reopening gets a fresh one; changing or disconnecting the app's repository, or deleting its Git account, removes its previews; a preview's deploy cancelled on Deployments sets its state, and Redeploy and Rollback live on the Previews tab only; a removal that gave up is queued again; health watch leaves previews alone; and the public comment never carries a build error or a server's name. **Open:** the router keeps and renews a removed preview's certificate (10.1). Taking it out needs the router stopped, a short outage for every app on the server, so the owner decides between removing them in one batch with a router restart, removing them when the runner updates, or accepting it.

## 33.2 Rollbacks

- **Where.** An older successful deployment of an app or Compose service, shown as "Previous version" (11.1), gets **Redeploy this version**. It is on the deployment's detail page and in its row's menu. People with deploy rights see it.
- **What goes back.** Only the code and image go back. The service's current variables and settings are used.
  - The confirm dialog says so: "Go back to 4f2a91c 'Fix checkout totals'? Your current variables and settings are kept."
- **Fast when the image is still there.**
  - If the image built for that deployment is still on the server, nothing is rebuilt. The runner starts it with the same rollout rule (6): the old version keeps serving until the new one is healthy.
  - Otherwise the deploy rebuilds from that deployment's commit, and the log says "The image for 4f2a91c was cleaned up, so it is built again."
  - An app deployed from an image goes back to the exact image recorded for that deployment (its digest), not to whatever the tag points to today.
- **Kept images.**
  - Each app keeps the images of its last 5 successful deployments on its server. The setting is "Versions kept for rollback", 1–20.
  - The daily Docker cleanup (9.4) never removes a kept image. Older ones are pruned.
  - The setting shows the disk space the kept images use.
- **Recorded as a deployment.** A rollback is a new deployment with the trigger "rollback" and the description "Rolled back to 4f2a91c". It becomes Active, and the version it replaced becomes Previous version.
- **Push deploys pause.**
  - After a rollback, push deploys for that service pause, so the next push doesn't undo it.
  - The service and the deployment show "Push deploys are paused because you rolled back," with **Resume push deploys**.
  - A manual deploy also resumes them.
- **Compose.** A Compose service goes back to that deployment's Compose file and images.
- **Databases have no rollback.** Their data isn't versioned. A database's deployments show no rollback, and point to Restore on the database's Backups tab instead (8).
- **The Agent.** For "roll back web", the Agent finds the last good version, names it with its commit and time, asks for confirmation, and uses the same action as the button.
- **Acceptance.**
  - Deploy version A, then version B. Rolling back to A with A's image kept builds nothing, serves A without a failed request in a simple load test, and records the rollback deployment.
  - The same rollback after A's image was pruned rebuilds A from its commit.
  - A push after the rollback doesn't deploy until push deploys are resumed.

### 33.2a How rollbacks are built (2026-12-11)

These choices fill in 33.2. Where they and 33.2 disagree, 33.2 wins.

**Records**
- Migration 0992 adds `rollback` to the deployment `trigger` check, plus two `deployment` columns:
  - `rollback_of uuid` (the deployment gone back to, `on delete set null`);
  - `image_digest text`: for an image-source app, the pulled image's repository digest (`registry/name@sha256:…`), when the runner reports one.
- Migration 0993 adds `deployment.compose_files jsonb`: a successful Compose deploy saves the Compose file and Nearzero's additions it ran with, and the digest of each pulled (not built) service image, as `{ composeFile, additionsFile, images: { <service>: <repo@sha256:…> } }`.
- Migration 0994 adds `service.push_paused_by uuid`, the rollback deployment that paused push deploys (`on delete set null`). Null means push deploys aren't paused.
- `deploy.keepVersions` in the service's deploy settings, an integer from 1 to 20, defaults to 5 ("Versions kept for rollback"). It is saved with `PATCH /services/:id/deploy-settings` like autodeploy, and is refused outside 1–20 with "Keep from 1 to 20 versions."
  - It counts earlier versions: the current version's image is always kept besides them.
  - A saved value outside 1–20 (edited by hand) is read as the nearest of 1 and 20; anything not a number as 5.

**API**
- `POST /deployments/:id/rollback` needs deploy rights on the service and answers 202 with the new deployment, like Redeploy.
  - Only a deployment whose status is "previous", of an app or a Compose service that still exists, can be rolled back to. Any other answers 409 "Only an earlier version that deployed successfully can be redeployed."
  - A database's deployment answers 409 "Databases can't be rolled back, because their data isn't versioned. Restore a backup on the database's Backups tab instead."
  - The deploy queue rules apply: a rollback waits behind a building deploy and replaces a waiting one, like a manual deploy.
  - The answer is `{ deployment, replaced, waiting, message }`, with "Rollback started", "Rollback queued. It starts when the running deploy ends." or "A deploy was already waiting; this rollback replaces it." The audit log records `service.rollback-requested`.
- A deployment's view gains:
  - `can.rollback`: true for a "previous" deployment of an app or Compose service, for someone with deploy rights;
  - `rollbackOf`: `{ id, commit, title }` or null.
- Trigger label "Rollback". The description (title) is "Rolled back to 4f2a91c" (7-character commit), or "Rolled back to nginx@sha256:1a2b3c4" for an image app (the digest's first 7 hex characters), or "Rolled back to the version of <date>" when neither is known.
  - The date is when the target went live, as "2026-12-09 14:05 UTC".
- A service's view gains `pushDeploysPaused`: `{ deploymentId, commit, at }` or null.
  - `commit` is null for a version without one; `at` is when the rollback went live.
  - The rollback deployment's detail gains `pushDeploysPaused: { serviceId, canResume }` while it is the one that paused them, else null. `canResume` is true with configure rights.
- `POST /services/:id/push-deploys/resume` needs configure rights and answers 200. It clears the pause and is recorded in the audit log.
  - It answers `{ resumed: true, message: "Push deploys resumed. The next push deploys." }`, or `{ resumed: false, message: "Push deploys aren't paused." }` when there was nothing to clear. The audit action is `service.push-deploys-resumed`.
- Retention (50 deployments per service) never prunes the rollback that paused push deploys.
- `GET /services/:id/kept-versions` answers:
  ```
  { keep: 5,
    versions: [{ deploymentId, commit, title, image, present, bytes }],
    totalBytes }
  ```
  It lists what pruning keeps, newest first: the current version and the last `keep` successful deployments before it, with whether each one's image is still on the server and its size. When the server can't be reached it answers `{ keep, versions: [], totalBytes: null, unavailable: "<why>" }`.
  - It needs access to the service's deployments. A database answers 409 "Databases keep no versions for rollback."
  - `image` is the deployment's recorded image; `present` is true when every image it names is on the server; `bytes` is what of it is there, or null. `totalBytes` counts each image once, however many versions share it.
  - With nothing deployed yet it answers `{ keep, versions: [], totalBytes: 0 }` without asking the server.

**The pipeline**
- A rollback deployment copies the source and build settings saved on its target (`source`, `requested_commit` from the target's `commit_hash`, `requested_tag`), and keeps today's variables, domains, ports, mounts and other settings.
- **Apps.** If the target's image is on the server (`image.list` by reference, as Reload does), nothing is built: the deployment reuses that image tag and doesn't count as a build (`deploymentBuilds` false). The log says "Using the image built for 4f2a91c; nothing is rebuilt."
  - Otherwise:
    - **Git:** rebuilds the target's commit. The log says "The image for 4f2a91c was cleaned up, so it is built again."
    - **Image source:** pulls `image_digest`. With no digest recorded (a deploy from before 1.2), the rollback fails before anything changes: "The image for this version was cleaned up and its exact digest wasn't recorded, so it can't be brought back. Deploy the tag you want instead."
    - **Upload:** rebuilds from the upload when it's still kept. Otherwise it fails: "The image for this version was cleaned up and its upload was replaced, so it can't be rebuilt. Upload that version again."
  - The rollout rule of 6 applies unchanged: listen check, switch, old version stops.
  - What happens goes by the target's own record, not by today's source type. An upload version of an app that now runs an image is built from its upload, not pulled.
  - Whether the image is still there is known only on the server. So an app's rollback starts as no build, and counts as one once it has to build.
  - A reused image keeps its target's build record (32.27c), with today's variables, ports and mounts. So "changes waiting" shows a build change when today's source differs.
  - A Git rebuild uses today's connection (URL or provider, SSH key) and build settings, at the target's commit. When it can't:
    - the app no longer deploys from Git: "The image for 4f2a91c was cleaned up, and this app no longer deploys from a Git repository, so it can't be rebuilt. Deploy the version you want instead."
    - the target has no commit recorded: "The image for this version was cleaned up and its commit wasn't recorded, so it can't be rebuilt. Deploy the commit you want instead."
    - the target was pruned while the rollback waited: "The version to go back to is no longer recorded, so it can't be brought back. Deploy the version you want instead."
  - An image pull by digest logs "The image for nginx@sha256:1a2b3c4 was cleaned up, so it is pulled again by its digest." It signs in with the saved registry login only when the digest is on the same registry as today's image.
  - An upload rebuild uses today's build folder while the app still deploys from uploads, else the target's.
- **Compose.** Runs the target's `compose_files`. Built services use the target's per-deployment tags when present, otherwise they are rebuilt from the target's commit. Pulled services use the recorded digests. A target with no `compose_files` (from before 1.2) fails: "This version was deployed before Nearzero kept Compose files, so it can't be brought back."
  - The log's first line after the fetch says "Using the Compose file that ran for 4f2a91c." Nearzero's additions are made again for the rollback, with its own deployment label and today's hostnames. The saved additions are a record of what ran, and give the built tags the target ran.
  - Built services: when every tag the target ran is on the server (`image.list` by reference), nothing is built, and the log says "Using the images built for 4f2a91c; nothing is rebuilt." The rollback runs those tags and records them in `image`.
  - When any of them is gone, the whole stack is built again, with the rollback's own tags, and the log says "The image for 4f2a91c was cleaned up, so it is built again."
  - A built service that names its own image (`image:` beside `build:`) has no version kept, since each build replaces it. So the stack is built again: "web names its own image, which each build replaces, so 4f2a91c is built again."
  - Pulled services: "web and db run the exact images 4f2a91c pulled, by digest." One with no digest recorded runs its tag as written: "db isn't pinned: no digest was recorded for it, so it runs postgres:17 as that tag is today."
  - A stack from a repository fetches the target's commit with today's connection even when nothing is built: the files its Compose file reads (bind mounts, env files, build contexts) go back with it. The Compose file's path is the target's own.
  - It goes by the target's record. A pasted-YAML version runs as pasted YAML, whatever the source is today. A repository version of a service that now deploys pasted YAML fails before anything changes: "4f2a91c came from a Git repository, and this Compose service no longer deploys from one, so it can't be brought back. Deploy the version you want instead." One with no commit recorded fails too: "This version's commit wasn't recorded, so its files can't be fetched again. Deploy the commit you want instead."
  - A Compose rollback starts as no build, like an app's, and counts as one once it has to build.
  - The other checks of a deploy apply to the target's file: missing variables, reserved ports, and privileged options on the Nearzero host.
  - After the rollback, the stack runs the target's file. A pasted file saved since then shows as waiting for a deploy.
- **Compose files and digests.** `compose.deploy`'s answer gains `digests`: after a successful `up`, the runner reads each running container's image and answers its RepoDigest for the repository the service names (`{ <service>: <repo@sha256:…> }`). A built image has none. A container it can't read is left out and never fails the deploy. The pipeline saves the pulled services' ones in `compose_files.images`. An older runner answers no `digests`, so `images` is empty. A rollback whose runner answers none records the digests it pinned, which are what ran.
  - Files that can't be saved once traffic moved are a warning (32.29a): "The new version is live, but its Compose files couldn't be kept with it: <why>. Going back to this version later won't be possible; deploy again to keep them."
- **Pushes paused.** A rollback that becomes active sets `push_paused_by` to itself.
  - While it's set, pushes, tags and deploy webhooks for that service record nothing and answer as they do for autodeploy off, with the reason "Push deploys are paused because you rolled back. Resume them on the service."
  - These clear the pause: a manual Deploy (trigger manual or agent), Resume, and a later rollback.
  - These leave it on: Redeploy, Reload and health-watch replacements.
  - The pause is set, and cleared by a manual deploy, when that deployment becomes active. A failed or cancelled deploy changes nothing.
  - While a rollback waits or builds, pushes, tags and deploy webhooks record nothing either and give the same reason, so they can't replace it in the queue.
  - A deploy webhook's ping answers with the same reason.
- **Image digests.** The runner's `image.pull` result gains `digest` (the pulled image's first RepoDigest for that repository), and the pipeline saves it as `image_digest`. An older runner returns none, so none is saved.
  - Repositories are compared as Docker reads them (`nginx` is `docker.io/library/nginx`). A digest the runner can't read answers `digest: null` and never fails the pull.
- **Kept images.** Pruning after a deploy keeps the current deployment's image plus the images of the last `keepVersions` deployments that became active (status active, not_running for a stopped service, or previous), for apps and Compose alike. An image used by any kept deployment is never removed, since a rollback reuses its target's tag.
  - A deployment uses the tags its `image` names and the tags made for it (`…:<first 8 characters of its id>`). A Reload or health-watch replacement shares its image this way, and so must a rollback: it records the tags it runs in `image`.
  - A successful Compose deployment's `image` is its built tags, ", "-joined.
  - Databases keep their last three images, as before: they have no rollback.
  - The daily Docker cleanup (9.4) never removes an image labelled `dev.nearzero.service`. The runner's `system.prune` gains `keepLabel`, which control sends, and Docker's prune skips images with that label (`label!=`). Nearzero's own images are pruned only by the per-deploy rule and by deleting their service.
  - An older runner that rejects `keepLabel` gets the plain prune, and the cleanup notification says "Update the runner so cleanup keeps versions for rollback."
  - A runner from before 33.2a doesn't reject the field: it drops it and prunes every unused image. A newer runner echoes `keepLabel` in its answer, so an answer without it gets the same sentence.
  - Untagged images go whatever their labels: a kept version is only ever run by its tag, and a rebuilt Compose image with its own name leaves its old one untagged.
  - The cleanup switch says "Removes unused images and build cache every day at 23:50 server time. Versions kept for rollback stay."

**Console**
- On a "previous" deployment, with `can.rollback`, show **Redeploy this version** in three places:
  - the deployment detail page header, next to Redeploy;
  - a row menu on the Deployments list;
  - a row menu in the service's Deployments panel.
- Confirmation: "Go back to 4f2a91c "Fix checkout totals"? Your current variables and settings are kept." with the button "Redeploy this version". After confirming, it opens the new deployment.
- A database's previous deployment shows no rollback. Its detail page says "Databases can't be rolled back. Restore a backup on the Backups tab." with a link to that tab.
- While `pushDeploysPaused` is set, the service page (apps and Compose) and the rollback deployment's page show "Push deploys are paused because you rolled back." with **Resume push deploys**.
- The deploy settings card has a number field "Versions kept for rollback" (1–20), with the disk space line underneath: "Kept images use 1.2 GB on <server>." or "Couldn't read the kept images: <why>".

What building the console settled (2026-12-11):
- **Naming the version.** The confirmation names a version by its short commit. Without one it says "the version of 2026-12-09 14:05 UTC" (when it went live), since the console isn't given the image digest.
- **Row menus.** The menu holds one item, Redeploy this version.
  - On the Deployments list it has a column of its own at the right, headed "Actions" for screen readers only. Rows without a menu leave the cell empty.
  - That column takes 34px. Ordinary project, environment and server names (32.18) now stay whole from about 1130px wide, not 1100px. Below that they are cut as before.
  - In the Deployments panel its button sits beside the row's button, not inside it, so opening it never opens the log. Rows without a menu keep its room, so the pills line up.
  - On phones it sits at the right of the status and time.
  - The Deployments list reloads its rows when a deploy goes live, so the version it replaced gets its menu.
- **The rollback's page** shows "Rolled back to" under Deployment, with the target's short commit and title ('4f2a91c "Fix checkout totals"'), linking the target. Without a commit, just its title.
- **The pause note** sits where "changes waiting" does: under an app's header on every tab, under the Compose page's buttons, and under the deployment page's header.
  - Resume push deploys shows only with configure rights, and asks nothing first. Its toast is the API's message.
- **Versions kept for rollback**
  - It is a row like the switches above it, described as "Images of this many earlier versions stay on the server, so going back to one needs no rebuild." On the Compose page it sits under the buttons.
  - Save saves it. The browser refuses anything but a whole number from 1 to 20 with "Keep from 1 to 20 versions.", as the API does. The toast is "Versions kept for rollback saved".
  - The disk line is read after the page shows, and only once its fold is open, since it asks the server.
  - Before any version is kept it says "No versions are kept yet." For a server the person wasn't given it says "on its server". Someone who can't see the service's deployments gets no line.

**The Agent**
- `rollback_service` takes a service name and an optional version (a commit prefix or a deployment id). With no version it picks the newest "previous" deployment.
- It confirms first with a form like delete_project's: "Roll web back to 4f2a91c "Fix checkout totals", deployed 2 days ago? Your current variables and settings are kept." with the buttons "Roll back" and "Cancel".
  - The form is a picker of purpose `confirm` with those two options, not a typed name: a rollback can be undone.
  - A version is a commit of at least 4 characters or a deployment id. Anything else asks for one of those.
- It then uses the same action as the button and follows the deployment like `deploy_service`.
- A database, or a service with no earlier successful version, gets the API's words.
- `resume_push_deploys` resumes paused push deploys. Its policy is "Create and configure services", like Resume's rights. `read_push_deploys` reports the pause.
- "roll back web" and "rollback web" go to the model with these tools. So does "redeploy previous web".

**Tests**
- Unit tests with the fake runner cover every rule above.
- The Docker deploys suite gains the 33.2 acceptance:
  - deploy A, then B; roll back to A while A's image is kept: no build, no failed request in a request loop during the switch, and a rollback deployment that is active with B previous;
  - remove A's image, roll back again: it is rebuilt from A's commit;
  - a push after the rollback deploys nothing until Resume.

## 33.3 Servers working together (built on the runner, no Swarm)

**Copies of an app on one server (replicas)**

- **The setting.** An app has a "Copies" setting, 1–10, with a default of 1.
- **Traffic.** It is spread across healthy copies.
- **Updates go one copy at a time.** Each new copy must be healthy before the next old one stops, so the app keeps serving during a deploy.
- **Restarts.** A copy that exits is restarted by the runner.
- **Logs.** The Logs tab's container picker (6) lists each copy.

**One app on several servers**

- **The setting.** An app's "Servers" setting can name more than one set-up server, each with its own runner. Each named server runs the app's copies.
- **Built once.**
  - The image is built on one of the app's servers and copied to the others over the runner link. No container registry is needed.
  - Every server runs the same image.
  - A deploy counts as Active only when every named server is serving the new version. If one server fails, the deploy is Failed and that server keeps its old version.
- **Addresses.**
  - Each server keeps its own hostname (`web.nolimit.example.com`).
  - A domain shared by all the app's servers needs one DNS record per server. The Domains page lists them: "Add these 2 records".
  - With Nearzero's managed DNS zone, Nearzero adds the records itself. It removes a server's record while that server is Not reporting, and adds it back when the server returns.
- **A server goes down.**
  - The app's page shows each server's copies and their status.
  - A server that stops reporting shows "Not reporting", and the others keep serving.

**Limits, said plainly**

- **Volumes keep an app in one place.** An app with a volume or bind mount can't have more than one copy, or more than one server, because its data would split. The setting is disabled with "This app keeps data in a volume, so it runs as one copy on one server."
- **Databases and Compose services stay on one server** in 1.2.

**Access and the Agent**

- **Access.** Changing copies or servers needs deploy rights on the app and access to every server named (32.11).
- **The Agent** can change copies and servers after confirming, and says which servers it will use.

**Acceptance**

- An app with 3 copies on one server keeps answering through a `docker kill` of one copy, and the copy is restarted.
- A deploy of that app has no failed requests in a simple load test.
- An app on 2 servers behind the managed DNS zone keeps serving when one server is powered off.
- After the server is powered back on, it catches up to the current version.

## 33.4 Analytics counts every server (added 2026-12-05)

Built differently in 37.1 (2026-12-14): Nearzero reads each server's request log instead of each runner sending requests in batches.

Since 32.21, nothing new is deployed on the Nearzero host. Analytics (13) reads only the host's router, so apps deployed after that change aren't counted. The owner chose to fix this in 1.2.0-dev rather than delay 1.1.0-dev.

- **Every server's requests.** Each server's runner reads its own router's request log and sends the requests to Nearzero over the runner link (D1), in batches. Analytics shows them with the host's, with the same columns, filters, long-text cuts (32.19) and countries (32.20).
- **Which server.** A Server column and filter show which server answered. Members see only requests to services they were given (32.13), and a server they weren't given reads "another server" (32.11).
- **One switch.** Turning request logging on or off applies to every server. A server that's offline gets the setting when it reconnects.
- **Offline servers catch up.**
  - While the link is down, the runner keeps requests up to a fixed size and age, and sends them when it reconnects.
  - Past that, the oldest are dropped, and the page says so for that server.
- **Cleanup.** Retention, cleanup and "Delete all" apply to every server's requests.
- **The old note goes.** "Requests to apps on other servers are not counted yet." is removed.
- **Light on the server.** Reading the log adds little CPU, and the router's log stays rotated, so disk use stays bounded.

**Acceptance**

- A request to an app on a server shows in Analytics within a minute, with its country.
- A server whose link was down for an hour sends that hour's requests when it's back.
- A member sees only their services' requests from any server.

## Open questions for the owner

1. **Certificates for an app on several servers.** One domain served by several servers needs the same certificate on each. Plain HTTP validation can reach the wrong server. The options are DNS validation (only with the managed zone or a DNS provider key) or one server getting the certificate and the runner link sharing it. This needs a decision before 33.3 is built.
2. **Several servers without the managed DNS zone.** If the person manages DNS themselves, a server that goes down keeps getting traffic until they remove its record. The options are to accept that and say so, or to require the managed zone for apps on several servers.
3. **Preview limit scope.** 33.1 limits previews per app. Should a workspace-wide limit be added too, so one busy repository can't fill a server?
