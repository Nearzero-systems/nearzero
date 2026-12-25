# 32. Owner's requests for 1.1.0-dev (2026-11-29)

The owner tested 1.0.0-dev on real servers and asked for the changes below. Each bullet is an acceptance line. The look rules of 21 still apply (21.2, 21.7, 21.9a, 21.9b, 21.10): Light default, 4px by 8px controls with 6px corners, no shadows, and instant under reduced motion. Version: **1.1.0-dev**.

## 32.1 Server details dialog

- **Header and tabs.** The dialog opens with a clear header: the server's name, its address and user, and one status badge (Ready, Setting up, Setup needed, Failed, Not reporting). Below the header are tabs:
  - **Overview:** address, port, user, SSH key, host key fingerprint with copy, setup finished, runner and its version, the description when there is one, and the app address card (32.3).
  - **Monitoring:** the server's CPU, memory and disk over time, and its alerts (14.2).
  - **Checks:** the validation list and "Check again".
  - **Security:** the security audit and "Run audit".
  - **DNS:** the server's hostname record, in the plain form of 32.3.
  - **Setup:** the last setup run's steps and log, and "Run setup again".
- **Tab behavior.** Tabs switch without leaving the dialog, and the arrow keys move between them. The chosen tab stays chosen while the dialog is open. A server that needs setup opens on Setup, and any other opens on Overview.
- **Grouped content.** Fields sit in titled groups rather than one long run of labels.
- **Bug, fixed:** once setup finishes, the dialog, the Servers list and every other place that shows the server say Ready, with no reload. The owner saw "Setup needed" after closing the dialog of a server whose setup had finished.
- **Phones.** At phone width the dialog is a full-height sheet. The six tabs sit closer together so all of them fit, down to 360px (2026-12-25), fields stack in one column, the checks grid is one column, and nothing scrolls sideways or is clipped.

## 32.2 Servers page on phones

- At every width a card shows the server's name, address, status and the number of services. The whole card opens the server's window; its other actions sit in one menu.
- At 375px wide:
  - each server is a card that shows its name, address, status and the number of services;
  - its actions sit in one menu;
  - Add server and the SSH keys tab work fully;
  - nothing is clipped or scrolls sideways.

## 32.3 Automatic hostnames, in plain words

The Domains page's automatic hostname panel and the server dialog's app address card say less, and say it more plainly.

- **One line per server:** its name, the hostname its apps get (`*.nolimit.example.com`), and one plain status:
  - **Ready:** "Apps on Nolimit get addresses like web.nolimit.example.com, with HTTPS."
  - **Waiting for DNS:** "Add one DNS record so apps on Nolimit get their own address." It shows the record (type A, name, value, each with Copy) and "Check again".
  - **Points elsewhere:** "*.nolimit.example.com points to 203.0.113.9, not to Nolimit (198.51.100.7). Change the record's value to 198.51.100.7." It also gets Copy and "Check again".
  - **Not set up:** "This server needs setup before its apps get addresses."
  - **Couldn't check:** when the DNS lookup itself fails, the line says so, with "Check again". Proxied records and IPv6-only records get their own sentence under Points elsewhere.
- **The record stays hidden when nothing needs doing.** When a server is Ready, its record sits behind "Show DNS record".
- **Short help.** The long "About HTTPS" text becomes one sentence: "Certificates are free, come from Let's Encrypt, and renew on their own." A "Learn more" link opens the docs.
- **Phones.** The panel works at phone width. The record's fields stack, and each keeps its Copy button.
- **Its look** changed in spec 39: a title of its own with an ⓘ, a line at a glance, the rows that need something first, and one aligned line per server.

## 32.4 Sidebar icons animate

- **What moves.** As in 0.1.79, each main sidebar icon plays a short animation of its own shape while the pointer is over its link, or while the link has keyboard focus, and stops when the pointer or focus leaves:
  - Projects: the grid's squares pulse in turn.
  - Deployments: the rocket lifts and settles.
  - Tasks: the spinner turns.
  - Analytics: the trend line draws itself.
  - Servers: the stacked boxes bounce.
  - Domains: the globe turns.
  - Agent: its dot grid twinkles.
- **How it moves.** Each animation runs 400 to 800 ms and stays subtle. The icon keeps its size and position, and the row doesn't move.
- **Where it works.** It works in Light, Dark and Dusk, in the collapsed sidebar and in the phone menu.
- **Reduced motion.** Under reduced motion there is no animation.
- **Build it in 1.0's own code.** No icon library that the console doesn't already use. Spec 21.7 gains this row.

## 32.5 About Nearzero and the console's own domain

- About Nearzero no longer shows the first-time setup checklist.
- Setting up the console's own public domain with HTTPS (as the checklist offered it) moves to **Settings → Domain**, a settings page of its own. It works exactly as before: the hostname, the DNS record to add with "Check again", and the result. Since 2026-12-22 the page is one table of Nearzero's addresses that checks again by itself (spec 45.3).
- The Domains page's "More" menu links to Settings → Domain.

## 32.6 Add user with policies in the same dialog

- **Choosing policies.** The Add user dialog, in both "Send invitation" and "Set a password", lists the workspace's access policies to choose from, with more than one allowed.
- **"New policy" in the dialog.** It opens an inline form with a name and the same grouped capabilities, with their one-line explanations, as the Access policies tab. Saving creates the policy, selects it for this person, and keeps the rest of the dialog as it was. Cancel discards only the new policy.
- **Who can use it.** Only people allowed to manage policies see "New policy".
- **Email field.** It refuses anything that isn't an email address, with the message under the field, before anything is sent.
- **Phones.** At phone width the dialog is a full-height sheet, the capability groups fold, and every control is reachable without sideways scrolling.

## 32.7 Resend in the keys section

- The keys section (the panel with OpenRouter and Firecrawl) gains a **Resend** card: "Optional · Sends this workspace's invitation and notification email. Get a key at resend.com."
- It has the key field, the From address, and the same Added / Not added state, Replace and Remove as the other keys.
- It is the same setting as the workspace's email settings in Members, so saving in either place shows in both.
- The rule that address-proving mail uses only the install's email settings (spec 31) is unchanged.

## 32.8 Removing 0.1.x before installing 1.0

The 0.1.80 bridge release will not be published, so the move from 0.1.x isn't available.

- **The installer.** When it finds 0.1.x, it stops before changing anything. It says that moving from 0.1.x isn't available, and that 1.0 installs once 0.1.x is removed. It prints the removal command: the 1.0 uninstaller with `--remove-0.1.x`.
- **The uninstaller.**
  - **Asking first.** When it finds 0.1.x, it names what 0.1.x has on the server: its containers, Swarm services, volumes, networks and folders. It asks before removing them, warning that this deletes 0.1.x's data and apps.
  - **Without asking.** `--remove-0.1.x` removes them without the question. `--yes` alone never removes 0.1.x.
  - **What it removes.** It removes 0.1.x's control plane containers, its Swarm services (and leaves Swarm when Nearzero created it), its Compose project and its apps' Compose projects, its networks and volumes, `/opt/nearzero`, `/etc/nearzero`, and its `nearzero` command. It never removes anything outside those.
  - **It points nowhere that doesn't exist.** It never prints an address that doesn't exist, such as `releases/0.1.80`.

## 32.9 Phone width everywhere touched

Every page and dialog changed by 32.1 to 32.7 works at 375px wide in Light, Dark and Dusk:
- nothing scrolls sideways;
- no text is clipped;
- controls can be reached and pressed.

## 32.10 One uninstall removes everything (added 2026-11-29)

The owner removed the platform, then set up another server, and setup stopped at step 3: 0.1.x's router container `nearzero-traefik` still held port 443 there. Removing Nearzero has to leave nothing behind, with one command.

- **On the Nearzero host:**
  - `curl -fsSL https://cdn.nearzero.dev/uninstall.sh | sudo bash` removes everything 1.0 created on the host: its containers, all of its volumes (data included), its networks, the images it pulled or built, its files and folders, and the runner.
  - The question before it starts says plainly that the data is deleted, and points to `sudo nearzero backup-db` first.
- **On every server the platform manages:**
  - Before removing the control plane, the uninstaller lists the servers with a connected runner and asks to remove Nearzero from them too. That covers their apps, databases, router, DNS server, volumes, files and the runner itself.
  - With yes (or `--yes`), each runner tears down what Nearzero created on its server, and the uninstaller waits for each one's result.
  - `--keep-servers` skips this.
  - A server that is offline or fails is named, with the one command to run on it: the same uninstaller.
- **0.1.x leftovers on a server:**
  - When 1.0's setup finds 0.1.x parts on a server, it stops at that step with a plain message: "This server still has Nearzero 0.1.x (nearzero-traefik, …)". It offers "Remove 0.1.x from this server", which lists what will go and asks first, then continues setup. 0.1.x parts are things like its router `nearzero-traefik` holding 80/443, its socket proxy, its DNS server, a Swarm membership, or its folders.
  - The same removal is `--remove-0.1.x` on that server (32.8).
- **Acceptance:**
  1. Install, add a server, and deploy an app with a database and a volume on both.
  2. Run the one uninstall command on the host.
  3. Check both servers: `docker ps -a`, `docker volume ls`, `docker network ls` and the Nearzero folders show nothing of Nearzero's.
  4. A fresh install then succeeds on the same machines with no manual step.

## 32.11 Members get the servers they're given, and the Agent respects it

The owner's access dialog listed "Servers: No servers yet. Servers you add appear here." while the workspace had two servers. This is a bug, and the owner wants to choose servers per member.

- **The dialog lists the servers.** The access dialog, for a member and for a policy, lists every server in the workspace, plus the Nearzero host when the workspace may use it. Ticking servers gives exactly those. "All servers, including new ones" still works.
- **A member sees and uses only their servers.** That holds in the Servers page, every server picker (new service, deploy target, tasks, backups), Monitoring, the Domains page's server rows, and Analytics.
  - Opening another server's address or API route answers like an unknown server (404).
  - A server with no access never shows up in counts, names or error messages.
- **The Agent stays inside the same limits.**
  - Its server list, server picker, guided flows and every server action include only the member's servers.
  - A request that names another server is refused: "You don't have access to that server."
  - Shared chats follow the viewer's access, as now.
- **Acceptance:**
  - A member given only Nolimit sees only Nolimit everywhere above, and deploys only there.
  - Their Agent offers only Nolimit and refuses "deploy to Superblocks".
  - Their API calls to Superblocks get 404.
  - The owner still sees both.

## 32.12 The setup dialog's banner tells the truth

- "Setup is already running…" shows only while a setup run is in progress on that server. Once a run stops, fails or finishes, the banner goes away at once, with no reload.
- The owner saw it beside "Setup stopped." and "Failed".

## 32.13 Give access to specific things, and show only what's given (added 2026-11-29)

The owner wants to give each member exactly the things they may use. A member must not even see anything they weren't given. This extends 32.11 from servers to everything.

- **Every kind of thing can be given one by one.** The access dialog, for a member and for a policy, lists each kind with "All, including new ones" or a choice of specific items:
  - projects, environments and services (as now);
  - servers, including the Nearzero host when the workspace may use it (32.11);
  - Git accounts (as now);
  - backup destinations;
  - notification channels;
  - DNS zones;
  - SSH keys.

  Capabilities still decide what they may do with what they're given. Giving one thing never gives the things inside or beside it unless the dialog says so: "A ticked project with nothing ticked inside it covers everything in it" stays the one stated exception. The dialog says this in one sentence per kind.
- **Seeing is access.** What a member wasn't given never appears anywhere for them:
  - in lists, pickers, counts and totals;
  - in search, switchers, breadcrumbs and the bell;
  - on the pages:
    - Deployments: only their services' deploys.
    - Tasks: only tasks on things they were given.
    - Analytics: only traffic to their services.
    - Monitoring: only their servers and services.
    - Domains: only hostnames of their services, and their DNS zones.
    - Backups: only their destinations and their services' backups.
    - Notifications: only their channels.
  - in error messages.

  A sidebar item with nothing in it for them is hidden, and its page answers the standard no-access page when opened directly.
- **Direct addresses and the API** answer 404 for anything not given, as if it didn't exist, never 403 with its name.
- **The Agent** sees and acts within the same limits: its lists, pickers, guided flows, answers and summaries only include what was given, and it never names the rest.
- **A new member starts with nothing.** Owners and admins see everything, as now.
- **Making no mistakes is part of the acceptance.** One test matrix covers every kind of thing in this list on every surface:
  - the console lists, pickers, counts and pages;
  - the API, list and by id;
  - search and the bell;
  - the Agent's lists and actions.

  Each case runs for a member given one item of that kind. They see and use exactly that item and nothing else of that kind. The matrix fails if any surface shows, counts or names an item not given.

## 32.14 Setup checks that the server can reach Nearzero, first (carried over)

This is the part of the earlier quick fix that was set aside on 2026-11-28.

- **The check comes first.** Before setup installs or uploads anything, it checks from the server that the address the runner will use is reachable: a TCP connect with a short timeout, using tools every supported system has.
- **When it fails,** setup stops at once and uploads nothing. The message names the address and explains the cause by its kind:
  - **loopback:** "127.0.0.1 is this server itself…";
  - **private or shared:** the server must be on the same network;
  - **public:** a firewall or security group must allow the port.

  Each message ends with what to do.
- **A reachable loopback address is allowed,** for example through a tunnel.
- **Add server and the setup dialog** show "Servers reach Nearzero at <address>", with a warning when that address is loopback, private or link-local.

## 32.15 Leftovers from round 3 (carried over)

- **Shared volumes (31b G2-08):** a volume shared by two apps can be backed up by someone who may back up every service that uses it.
- **Replaced containers (31b G2-06):** when Nearzero replaces an unhealthy container, the service's Logs tab shows a line saying when and why, as the deploy log does.
- **Node retry (30b R2-08):** a build that fails on its Node version is retried once with the next supported Node major version, and the log says so.

## 32.16 Third-party notices (carried over)

- **What's covered.** The image and each GitHub release carry `THIRD_PARTY_NOTICES`. It lists every bundled npm package and the bundled Railpack, Nixpacks and pack binaries, each with its license text.
- **Where it lives.** The file is at `/app/THIRD_PARTY_NOTICES` in the image, `LICENSE` and `NOTICE` sit beside it, and the release attaches it.
- **Kept current.** A script makes the file from the lockfile and the pinned builder versions. CI fails when it's out of date.

## 32.17 Repository basics (carried over)

- **SECURITY.md:** how to report a vulnerability privately (GitHub's private vulnerability reporting), and which versions get fixes.
- **The GitHub repository** has a description, the website link and topics.
- **Pre-releases:** a `-dev` or other pre-release version is published as a GitHub pre-release, never marked "Latest".

## 32.18 Deployments list: long descriptions don't push the table (added 2026-11-29)

The owner's Deployments page showed long commit messages under each service, like "fix(seo): update social preview title, description & OG image for WhatsApp links · e7a3c0e · push". They widened the Service column so much that the Status column was cut off at the right edge ("Activ", "Previ").

- **One line, ellipsis.** The description line under each service (commit message, short commit and trigger) is one line, cut with an ellipsis at the column's width.
  - The full text shows on hover and keyboard focus, and in the deployment's own detail page.
  - The short commit and the trigger ("push", "redeploy") stay visible after the cut message, never cut themselves.
- **The table fits the page.** Every column is visible with no sideways scrolling at desktop widths, and Status is never clipped. Service gets the remaining width, and the other columns keep their natural width.
- **Narrow widths.** At tablet and phone widths the table becomes stacked rows, as the other lists do at phone width (21.8). Each row shows the service, its one-line description, and its status and time.
- **The same rule everywhere.** It applies wherever a deployment's description shows in a list: the service's Deployments tab, the bell and the Agent's deploy summaries.

## 32.19 Analytics request log: long paths don't spill into other columns (added 2026-11-29)

In the owner's request log, a long path (an mp3 file name of about 150 characters) ran over the Status, Duration and Client columns and printed on top of them.

- **One line, ellipsis.** The Request cell is one line, cut with an ellipsis at its column's width. The hostname stays visible, and the path is cut from the middle of its own text so the file name's end stays readable: `sp.example.in/assets/aistudio/Tum_Prem_Ho…Records_dOA98jg.mp3`.
- **Full text on demand.** The full request shows on hover and keyboard focus, and in the request's detail when the row is opened. Copy copies the full URL.
- **No overlap.** No cell's text ever draws over another cell. The table fits the page with every column visible, and stacks at phone width (21.8).
- **The same rule for other long values:** user agents, referrers and long hostnames.

## 32.20 Countries for request traffic, with no third party (added 2026-11-29)

- **Lookups never leave the server.** Each request in Analytics gets its client's country from a table that ships inside Nearzero. No address is ever sent anywhere to look it up, and no outside service, account or key is needed.
- **The data.** The table is built at release time from the five regional internet registries' public delegation files (AFRINIC, APNIC, ARIN, LACNIC, RIPE NCC). They list which country each IPv4 and IPv6 block is registered to.
  - The build records the files' dates.
  - The table is refreshed with every release.
  - Its license and source are listed in THIRD_PARTY_NOTICES (32.16).
- **What people see:**
  - a Country column in the request log, with a flag and the country's name, and the code on hover;
  - a country filter;
  - a "Top countries" card beside the existing top cards, with requests and errors per country.

  Private, loopback and other non-public addresses show "Private". Addresses in no block show "Unknown".
- **Saved with the request.** The country is worked out when the request is recorded and saved with it, so old records keep the country they had. Records from before this change show "—".
- **Honest about accuracy.** A short note on the card says: "Countries come from where each address block is registered, so VPNs, cloud networks and some mobile networks may show another country."
- **Fast and small.** A lookup is fast enough for every request (a binary search over sorted ranges). The table adds no more than a few megabytes to the image.

## 32.21 Nothing new is deployed on the Nearzero host (added 2026-12-04)

The owner found "Nearzero (local)" first in the Server picker of the create dialogs, and chosen by default. For them, deploying onto the machine that runs Nearzero itself makes no sense: apps belong on servers.

- **Not offered.** The Nearzero host is not a choice anywhere a server is picked for a new service: the create dialogs for applications, databases and Compose services, and the Agent's tools. The first ready server the person can use is chosen by default.
- **Refused.** The API and the Agent refuse to put a new service on the Nearzero host, or to move one onto it, with: "Nearzero's own machine isn't a place to deploy. Choose one of your servers."
- **What's already there keeps working.** Services already on the host keep running, deploying, backing up and showing logs as before. Their pages name the host as before ("Nearzero host").
- **No server yet.** With no ready server, the create dialogs show the existing message that there's no server to deploy to, and how to add one.
- **The host's own monitoring stays where it is**, under Settings → About (it was never on the Servers page). Host tasks stay too (spec 12): tasks aren't services. Only deploying onto the host goes away.
- **Nothing else puts a service there either.** Copies into a new environment skip services on the host. `sudo nearzero import` puts nothing on the host.
- **What this changes elsewhere:** 06 6.1, 08 8.1, 09 (the host as a deploy target, and the "Use the Nearzero host" row of 9.8), 19 (the guided Git import's server step), 22.2 and 24 G3. The host runs Nearzero only. The "Use the Nearzero host" right now covers only services that were already there.
- **Analytics (spec 13) still counts only requests through the Nearzero host's router**, so apps deployed after this change aren't counted in 1.1.0-dev. The owner decided on 2026-12-05 that Analytics reads every server's router in 1.2.0-dev ([33](33-owner-requests-1-2.md) 33.4).

## 32.22 Builds work on Docker 29 servers (added 2026-12-04)

The owner's Railpack builds on a newly set up server failed at the very end with "The build didn't leave an image named nearzero/…:…", right after the build log showed that image named and unpacked. Here is why:

- Server setup installs the current Docker, 29, which keeps images in containerd.
- The runner reads a built image with `docker image inspect --format '{{.Id}}{{"\n"}}{{json .Config.Labels}}'`. The Docker CLI can't read `.Id` from its typed answer, so it falls back to the raw JSON. Docker 29 leaves empty fields such as `Labels` out of that JSON. For an image with no labels the template then fails with `map has no entry for key "Labels"`, and the runner took the failure to mean "no such image".
- Railpack and buildpacks images have no labels, so every such build failed.
- The end-to-end tests ran on Docker 28, where the field is there as `null`, so they didn't catch it.

The acceptance lines:

- **Builds finish.** Railpack, buildpacks, Nixpacks, Dockerfile and static builds deploy on Docker 28 and Docker 29, with either image store. An image built without labels gets Nearzero's labels as before.
- **Reading Docker's answers.** This applies everywhere Nearzero reads a `docker … inspect` answer: the runner, the control plane, and the install and uninstall scripts.
  - A field that is missing, empty or `null` means "none". It never means "no such object". Only Docker saying the object doesn't exist means that.
  - The runner and the control plane read the JSON, from standard output only.
  - The install and uninstall scripts run where no JSON reader can be counted on, so they may keep `--format` templates. Every field such a template names must be on the Docker CLI's typed answer, checked to print the same on Docker 28 and 29, so the CLI never falls back to the raw JSON.
  - The runner's Engine API client asks for API 1.47, where Docker 29 still gives empty fields as `null`. Asking for 1.52 or later means reading those answers the same way.
- **Errors tell the truth.** When an image is really missing, the message says so. When Docker's answer can't be read, the message says that and quotes Docker, instead of claiming the image is missing.
- **Tested on Docker 29.** The end-to-end Docker host runs Docker 29 with the containerd image store, the default for new installs. Unit tests feed every reader Docker 29-shaped answers. An end-to-end case deploys a Railpack app and serves it.

## 32.23 Fixes from the review before 1.1.0-dev (added 2026-12-05)

An independent review of 32.1 to 32.22 found the problems below. Each bullet is an acceptance line.

### 32.23a Access: nothing not given reaches a member

- **Notification channels deliver only what their person may see.**
  - A channel remembers who last set where it sends: its URL, address, chat or key. That person is the channel's person.
  - An event goes to a channel only when the channel's person may see what the event is about. The event's text then passes through that person's redaction (32.11), so a server they weren't given reads "another server".
  - Owners and admins see everything, so their channels get everything, as now.
  - Existing channels count as set by whoever created them. A channel with no known creator counts as set by the workspace's owners.
  - Repointing a channel someone else set narrows it to what the new person may see.
- **Backup destinations can't be turned against other people's backups.**
  - Someone may change a destination's endpoint, bucket, path or keys, or delete it, only when they may back up every service whose schedules use it.
  - Otherwise the change is refused with "Other backups use this destination too, so you can't change where it points or remove it." The refusal names nothing.
  - Renaming a destination stays allowed.
- **A shared volume shows only to someone who may see every app using it.** Anyone else sees neither its name nor the other app's id, anywhere: the service's API, the Backups tab, run logs or the restore picker.
- **A DNS zone given shows only its own records.** A member given a zone sees:
  - the records of services they were given;
  - the zone's records that belong to no service.

  Other services' records don't show.
- **Shared Agent chats follow the viewer.** The author's messages and the model's words reach another viewer only through that viewer's redaction.
  - The redaction covers the names of every server, project, environment, service, destination, channel, zone and SSH key the viewer wasn't given, in any letter case.
  - A shared chat whose steps touched anything the viewer wasn't given says so at its top: "Parts of this chat are about things you weren't given, so they're hidden."
  - Files attached to the chat follow the same rule. A text file reaches another viewer through their redaction. Any other file (an image, a PDF, an archive) opens only for its author, owners and admins. Another viewer sees its name, redacted, and "Only the person who attached this file can open it."
  - A link in the chat to something the viewer wasn't given (a hostname, a page in the console) isn't shown as a link. Its text is redacted like any other words.
- **No counts of what isn't given.**
  - Monitoring's alert card counts only the channels the person sees.
  - SSH keys drop "N more you can't see" and `onHiddenServers`; the Agent drops `alsoUsedByServersYouCantSee`.
  - A project's delete plan never lists or counts services the person wasn't given. Deleting a project that holds any is refused with "This project has things you weren't given, so you can't delete it."
  - Removing a zone used by services the person can't see is refused without saying how many.
- **Error messages name nothing hidden.**
  - A name that's taken answers "That name is already taken in this workspace."
  - An address that's taken answers "That address and port are already used in this workspace."
  - Neither echoes or rewrites anything else.
- **Redaction ignores letter case**, and a deployment's view never carries the real id of a server the viewer wasn't given.
- **The access dialog's sentences are true.**
  - For a server: managing a server you were given includes its terminal and containers, so it reaches everything on it.
  - For a channel or zone: the person also needs the capability that shows that kind.
- **A volume schedule shared with other apps keeps running.**
  - A schedule with no known person runs with the workspace owners' rights.
  - Editing a schedule makes the editor the person it runs for.
  - A schedule whose person has left fails with "The person this schedule runs for has left the workspace; edit the schedule to take it over."
- **The Resend card is true.** An email notification channel can send through the workspace's email settings, the same key and From address the Resend card and Members set. New email channels use them unless they're given their own.
- **The Agent keeps shared volumes shared.** Adding a mount through the Agent saves the app's other mounts as they were. A volume shared from another app stays shared, the same as when the mount is added in the console. (Found while building this: the Agent's add-mount re-saved shared mounts as the app's own.)
- **Tested across kinds.** New tests cover each line above with a hidden thing beside a given one: a hidden service on a given server, in a given zone, using a given destination, or sharing a given app's volume.

### 32.23b Installing and uninstalling

- **The control plane can be down.** Before deleting the database, the uninstaller reads the servers from it, starting the database alone if it must. It names each server with a connected runner and the one command to run there. If it can't read them at all, it says so and asks before going on.
- **Nothing of setup is left behind.**
  - The uninstall removes what setup added, and only that:
    - the firewall rules for 80 and 443 that setup added;
    - the SSH configuration backup setup made;
    - Nearzero's Docker daemon log;
    - the Docker CLI plugins setup installed;
    - `/var/lib/nearzero`, even after a setup that stopped early.
  - Setup records what it adds so the uninstall can tell.
  - The Docker group and Docker itself stay.
- **0.1.x is removed completely, and nothing else.**
  - 0.1.x's volumes go even when no container uses them.
  - `/opt/nearzero` goes only when it holds 0.1.x's files.
  - A server that joined a Swarm for 0.1.x leaves it.
  - `docker_gwbridge` is removed only when the server leaves the Swarm.
- **The installer finds 0.1.x the way the uninstaller does**: by its folders, containers and Swarm services, not only by `/opt/nearzero/.env`.
- **The move from 0.1.x isn't offered anywhere (32.8).**
  - `nearzero help` doesn't list `import` or the `migrate` commands, and `export` doesn't describe a move.
  - `import` says that moving from 0.1.x isn't available. It never puts a service on the Nearzero host.
- **Terminal output is safe.** Server names and runner messages printed during uninstall have control characters removed.
- **`--yes` says what it does.** Its help says it also removes Nearzero from every connected server unless `--keep-servers` is given.
- **Docker templates.** Templates in the scripts name only fields of the Docker CLI's typed answer: `.ID`, not `.Id`. The same output on Docker 28 and 29 is checked by a test that runs the real templates.

### 32.23c Server setup and the console

- **Settings → Domain everywhere.** No message still sends people to "About Nearzero (Configure public domain)".
- **Ready without a reload, always.** A server whose setup was started from its dialog turns Ready on its card and in its menu even if the dialog was closed before setup began. The Servers page keeps watching while any server is setting up, with no time limit.
- **A stale setup run ends.** A run that stops reporting for 10 minutes is marked failed with "Setup stopped reporting." Its banner goes, and "Run setup again" comes back.
- **One name per state.** The Checks tab's verdict uses the header badge's words. "Finish setup before deploying." shows only while setup isn't finished.
- **The Checks tab tells the truth about Docker.**
  - An empty or unreadable Docker answer makes the Router and Private network checks "Couldn't check", quoting Docker.
  - The network is read from Docker's JSON.
- **Reaching Nearzero, edge cases (32.14).**
  - A host name that resolves to a private address gets the private-address warning.
  - A bash without `/dev/tcp` falls back to `nc`.
  - `nc` gets `--` before the address.
  - When the check itself can't run, setup stops and says so; it doesn't go on.
- **The DNS tab never goes blank.** When its card can't load, it says so, with "Try again".
- **Add user's email field.** Empty, it says "Enter their email address." Addresses with an empty or doubled dot in the domain are refused.
- **Country names at 640 to 1279px.** The cell shows the flag and code, and the country's name on hover and focus.
- **The Agent page at phone width (32.9).** The sweep found 46 problems at 375px:
  - With the chat list open, the page behind it can't be reached by pointer, keyboard or screen reader, the same as behind any other sheet. The sweep counts a control behind an open sheet as covered only if it can still be reached.
  - While a turn runs, its last step is never hidden behind the message bar. The page can scroll it above the bar.
- **The console's browser tests pass.** Every suite in `apps/console/e2e` and the sweep's seed work with 32.21, creating services on a server and setting up "already on the host" cases directly. Every suite passes.

## 32.24 Tests run on the newest Docker too (added 2026-12-05, asked by the owner)

32.22 happened because server setup installs Docker's newest release, while the tests ran an older one. 32.22 moved the tests to Docker 29. Setup still installs whatever is newest, so the next Docker release could do the same thing.

- **One setting picks the test servers' Docker.** Every suite whose test server is a Docker-in-Docker host takes its Docker from `NZ1_E2E_DOCKER`. Today the image is named in two files (`e2e/runner/dind.ts`, `e2e/install/host.ts`). After this, it's named in one place.
  - Unset, or `29`: Docker 29 with the containerd image store. This is today's default and what a new server gets.
  - `newest`: Docker's newest stable release (`docker:dind`), with the image store a new install of it uses.
  - `29-classic`: Docker 29 with the classic image store. Servers upgraded from Docker 28 keep this store, and 32.22 left it untested end to end.
  - Any other value stops the run and lists the accepted values.
- **A run says what it tested.** Before its first test, each suite prints its test server's Docker version and image store, for example "Test server: Docker 29.2.1, containerd image store". If the store doesn't match what was asked, the run fails before any test.
- **The setup suite builds from source.** The server-setup suite's Ubuntu server gets Docker from setup itself, as people's servers do. Besides its image app, it builds an app from source with Railpack there, deploys it, and checks that it answers. This alone would have caught 32.22, since that suite's server already ran Docker 29.
- **Every builder deploys end to end.** 32.22 says buildpacks builds work on Docker 28 and 29, but only unit tests check that. The deploys suite gains a buildpacks case: the same Node app, built with the buildpacks builder, gets Nearzero's labels, deploys and answers. It runs with every `NZ1_E2E_DOCKER` value, like the Dockerfile, Railpack, Nixpacks, static and image cases.
- **CI runs it every week.**
  - A new GitHub Actions workflow, "Newest Docker", runs every Monday and on demand.
  - It runs every Docker-in-Docker suite (runner, deploys, domains, backups, m10, compose, install, uninstall) with `newest` and with `29-classic`.
  - It also sets an Ubuntu server up and restarts it from Nearzero (46.7), once: setup installs Docker's newest release there itself.
  - Each suite and setting is its own job, so one failure doesn't hide the others.
  - Each job's summary names the Docker version and image store it tested.
- **Releases wait for it.** The release workflow runs the deploys suite with `newest` next to the install suite, and doesn't publish if it fails.
- **A failure that is a real Nearzero bug** is fixed under 32.22's rules, with a unit test fed that Docker's answer.
- **Documented.** CONTRIBUTING.md lists `NZ1_E2E_DOCKER` and its values.

**Acceptance**

- The deploys, install and uninstall suites pass locally with `newest` and with `29-classic`. Each run prints the Docker version and store it used, and the Railpack case deploys and serves.
- The server-setup suite passes with its Railpack app.
- Every suite still passes with the default.
- The workflows are checked for errors locally. They are proven on GitHub only once they run there, which needs the repository pushed.

## 32.25 Servers' runners update themselves after an upgrade (added 2026-12-05, the owner's choice)

The 32.22 fix lives in the runner. Running the install command again updates Nearzero and the Nearzero host's own runner (3), but every other server keeps the runner it was set up with, and nothing says so. A runner from 1.0.0-dev is still accepted, so after an upgrade to 1.1.0-dev the owner's server would keep failing Railpack builds. The only way to update it today is "Run setup again". The owner chose automatic updates.

- **Which servers.** A set-up server whose runner is older than the Nearzero it connects to is updated to the runner Nearzero carries.
  - Versions compare as semantic versions, so 1.0.0-dev is older than 1.1.0-dev.
  - A runner of the same or a newer version is left alone. A runner is never moved to an older version.
  - The Nearzero host's own runner is still updated by the installer (3).
- **When.**
  - Right after an upgrade, for every server that's connected.
  - Each time an older runner connects, so a server that was off during the upgrade updates when it's back.
  - Only while nothing runs on that server: no build, deploy, task, backup or restore. Busy servers wait, and running work is never stopped for an update.
  - Work started during an update waits for the new runner, then runs. It doesn't fail because of the update.
  - One server at a time per workspace is enough. Updates don't need to be fast.
- **How.** Runners from 1.0.0-dev can't update themselves, so the update goes over SSH, the way setup does. It uses the server's recorded SSH key, user and host key.
  - It replaces only the runner: the binary for the server's platform, chosen as setup chooses it, checked against Nearzero's SHA-256 before it's installed. The runner is then restarted with the server's service manager (systemd, OpenRC, or none).
  - No other setup step runs. Docker, the router, settings, credentials and firewall rules are untouched.
  - The old binary is kept. If the new runner hasn't connected within 2 minutes, the old one is put back and restarted, and the update counts as failed.
  - A host key that doesn't match the recorded one is never accepted. The update stops and says so.
- **Apps keep serving.** Containers, databases and the router keep running while the runner restarts. The router container isn't recreated. No request to an app fails because of the update.
- **What people see.**
  - The server's Overview shows the runner's version. While an update runs, the card and Overview say "Updating the runner to 1.1.0-dev".
  - A failed update leaves the old runner working. The card and Overview say "This server's runner is 1.0.0-dev and Nearzero is 1.1.0-dev. Updating it failed: <reason>." The reason uses setup's messages, for example passwordless sudo missing, SSH refused, or a changed host key.
  - The failure message comes with **Update runner**, which tries again now. It shows only to people who may set up that server. A failed update is also retried each time the runner reconnects, and once a day.
  - Each update, finished or failed, is recorded in the audit trail as done by Nearzero, with the server and both versions.
  - The Agent reports a server's runner version and any failed update, and can't start one.
- **Words.** The refusal message for a runner below the supported protocol keeps naming "Run setup again". The server's page now also offers "Update runner" there (25 D1, 31c G3-05).

**Acceptance**

- A server set up with an older runner updates by itself after Nearzero is upgraded. It's tested with Ubuntu with systemd and Alpine with no init system, with OpenRC covered by unit tests.
  - Its runner reports the new version.
  - An app on it answers every request throughout.
  - The router container is the same one.
  - Its next Railpack deploy works.
- A server running a deploy updates only after the deploy finishes.
- A server that was off during the upgrade updates when it comes back.
- An update whose new runner never connects puts the old one back, and the server keeps working.
- A server whose SSH login fails shows the failure with "Update runner", and its old runner keeps working.

## 32.26 The owner's console requests (added 2026-12-05)

This changes 10.3, 10.4, 15.1 and 16.1 where they differ. The look rules of 21 apply, phone width included.

**Members & access → People** (done, cc714aa). The filter row sits 16px above the Members heading. Each section heading sits 8px above its table or line. The Invitations section starts 24px below the members table, and the no-match line's own padding counts toward those 24px.

**Git providers.** A provider someone else connected says who: "Connected as <account> · added by <name>", or its status followed by " · added by <name>". It never ends in "<name>'s" on its own.

**Notifications**
- **Add Notification** is in the page's title strip, on the right, as Add domain is on Domains. The label keeps the original's words (21.10).
- The channels table never cuts off Edit and Delete. The Events cell wraps. A table wider than the page scrolls in its own box (21.5).

**Domains: a switcher between the two kinds of hostname**
- When the workspace has a platform domain, the Hostnames tab starts with a horizontal two-part switcher. Each part shows its count:
  - **Custom domains**: hostnames on domains the workspace owns (DNS source "Your DNS provider", or "Nearzero DNS · <zone>"). "N services have no domain" follows them.
  - **Automatic hostnames**: the Automatic hostnames card (each server's wildcard record, "Give it a hostname", About HTTPS) comes first. The hostnames Nearzero gave apps under the platform domain (DNS source "Platform domain") follow.
- Search and Show apply within the chosen part. Refresh and "Checked at" stay.
- The choice is kept in the address (`?view=custom` or `?view=automatic`), so a reload, Back or a shared link opens the same part. With no choice in the address, Custom domains opens when there is at least one; otherwise Automatic hostnames opens.
- Switching happens in place, with no page load:
  - The highlight slides to the chosen part over 180ms, and the content fades from one part to the other.
  - With reduced motion, nothing moves.
- **Keyboard.** The switcher is a tab list: arrow keys move between parts, and focus shows.
- **Phones (375px).** The two parts share the width, and their labels never wrap or get cut off.
- **Empty parts** say so in one line:
  - Custom domains: "No custom domains yet. Use Add domain to connect one you own."
  - Automatic hostnames: "No app has an automatic hostname yet."
- Without a platform domain nothing is automatic. There is no switcher, and the tab is as before.

## 32.27 Three things the owner hit deploying a backend from GitHub (added 2026-12-07)

The owner created an Express backend from a GitHub repository on a server.
- The first deploy failed with "could not read Username for 'https://github.com': terminal prompts disabled". Redeploying worked.
- The app then showed Running, but its hostname answered "Bad Gateway". It has a PORT variable.
- After changing variables, nothing said they only reach the app on its next deploy.

This entry fixes each case in general, not only for that app. It changes 6.1, 6.5, 6.8, 6.9, 16 and 30b R2-01 where they differ.

### 32.27a Fetching from a connected Git provider

The cause of the first failure couldn't be confirmed from the code: the first deploy and later ones take the same path. So the fetch must work whichever way the host asks for credentials, recover from a refused token, and say exactly what it used.

- **Credentials both ways.** With a provider's credentials, git still gets the Authorization header (only for the repository's own scheme, host and port). It also gets an askpass helper that answers git's username and password prompts with the same credentials.
  - This way, a host that asks for credentials instead of taking the header still gets them. So does a git too old to read configuration from the environment.
  - Neither the token nor the header ever appears in a URL, in a command's arguments, in a file's contents, or in the log.
  - The helper is a small script that reads them from its environment. It is created for the fetch only, with mode 0700, and removed afterwards, even when the fetch fails or is cancelled.
- **The log says which access is used:**
  - "Fetching <branch> from <url> with the GitHub connection <account>" (likewise for GitLab, Bitbucket and Gitea, with their names).
  - "… with the SSH key <key name>".
  - "… without signing in" for a URL source with no key.
- **A refused token is renewed, then tried again.** When the host refuses a provider's credentials, Nearzero forgets the cached token and asks the provider, with a new token, whether the connection can see the repository.
  - If it can, the deploy waits 3 seconds and fetches again with the new token. If that is refused too, it waits 6 seconds and tries once more, for 3 fetches in all. Each retry says so in the log, for example: "GitHub refused the access token; trying again in 3 seconds with a new one."
  - If it can't, the deploy fails and names the account and the repository. For GitHub: "The GitHub connection <account> can't see <owner/repo>. On GitHub, give the Nearzero app access to that repository (Settings → Applications → Configure), then deploy again." Other providers get their own words.
  - A provider source's failure never suggests an SSH URL.
- **Pasted private URLs.**
  - **In New application's public URL path:** when the address can't be read without signing in, and one of the workspace's connected providers can see that repository, the wizard switches to that provider.
    - It says so: "This repository is private. Nearzero will fetch it with your GitHub connection <account>."
    - It loads the repository's branches as when the repository is picked from the list.
    - Only providers the person may use count.
  - **At deploy time:** when a URL source without an SSH key is refused and a connected provider can see that repository, the failure says: "<owner/repo> is private. Your GitHub connection <account> can see it: switch the source to it in Settings → Source." The source is never switched without the person.
- **Older runners.** A runner without the askpass helper still works as today. The renewal and retry happen in the control plane, so they work with any runner. An auth refusal is recognized from the runner's existing words too.

### 32.27b Traffic goes where the app listens, or the deploy says why not

The Bad Gateway had two causes:
- **The PORT variable.** The app has a PORT variable, so it listened on that port. Nearzero routed to 3000, because its image declares no port, and its own PORT was overridden by the person's.
- **Create URL saves a port.** Create URL in the service header saves the service port of that moment (3000 by default) on the hostname. That hostname then keeps sending traffic there, whatever port the app later uses.

In general, a hostname answers Bad Gateway whenever nothing in the container accepts connections on the routed port. That happens when:
- the app listens on another port;
- the app listens only on 127.0.0.1;
- the app hasn't started its server yet, or never does.

**Choosing the service port.** With no port typed in Settings, the order is now:
1. the PORT variable, when it is a whole number from 1 to 65535 (the service's own, or shared, after references are replaced);
2. then, as before, the first published port, the port found last time, the image's EXPOSE ports, Static's 80, and else 3000.

The deploy log says which, for example: "Service port 5000: your PORT variable."
- A typed port still wins. When it differs from the PORT variable, the log warns: "Settings say port 3000, but your PORT variable is 5000, and the app gets PORT=5000. Traffic goes to 3000."
- Nearzero sets PORT to the service port only when the service has no PORT variable, as today.

**Hostnames follow the service port unless someone chose a port for that hostname.**
- Create URL (service header) and "Give it a hostname" no longer save a port unless one was typed.
- A migration clears the saved port of every application's automatic hostname whose port equals the service's saved service port (3000 when none is saved). These were saved implicitly, and clearing them changes no route today. Any other saved port is left alone.

**The deploy checks that the new version accepts connections before traffic moves to it.** This applies to an application with at least one route, on Deploy, Redeploy and Reload.
- After the container is stable, the runner reports the container's listening TCP sockets: port and address, for IPv4 and IPv6.
  - It reads them from the container's network namespace. Where that can't be read, it asks inside the container.
  - It never needs anything installed in the image.
- The deploy waits up to 2 minutes for a listener on every routed port. The log says once: "Waiting for the app to listen on port 5000…". Each outcome:
  - **Listening on all addresses (0.0.0.0 or ::):** the routes are written as today.
  - **Listening only on 127.0.0.1 or ::1:** the deploy fails: "The app listens on 127.0.0.1:5000, which only the container itself can reach. Make it listen on 0.0.0.0, for example app.listen(port, "0.0.0.0")."
  - **Listening on another port, with no port typed:** when exactly one port listens on all addresses, traffic goes there. That port is saved as the service port, and the log says: "The app listens on 8080, not 3000, so traffic goes to 8080." With more than one, the deploy fails and lists them: "The app listens on 8080 and 9229, not on 3000. Set the service port in Settings to the one that serves web traffic."
  - **Listening on another port, with a typed port, or a hostname with its own port:** the deploy fails and names both, for example: "api.example.com sends traffic to port 3000, but the app listens on 5000. Change the port in Settings (or that hostname's port on Domains) so they match."
  - **Nothing listening after 2 minutes:** the deploy fails: "The new version is running, but nothing accepts connections on port 5000 after 2 minutes, so visitors would get Bad Gateway. Check its logs: it may be stuck before it starts its server, or exit its server on an error."
  - **The sockets can't be read** (an older runner, or a refusal): the check is skipped, and the log says "Couldn't check which ports the app listens on." It never fails a deploy.
- A failed check keeps the old version serving, as any failed start does (23.1). The failed deployment keeps its log and the container's last output.
- An app with no route (no hostname) isn't checked.
- **Words in Settings.** The service port field's hint becomes: "Leave it empty to use your PORT variable, or the port the image declares." The Overview shows where the port came from: "5000 · from your PORT variable", "3000 · default", or "8080 · set in Settings".

### 32.27c Saved changes wait for a deploy, and the page says so

- **What each deploy records.** Each successful deploy of an application or a database records what it applied. The record holds SHA-256 fingerprints of canonical JSON, one per group, and never the values:
  - runtime variables (own and shared, after references);
  - build variables;
  - the source and build settings (applications);
  - ports;
  - mounts;
  - the settings a database applies on deploy.
- A Reload records the groups it applies (runtime variables, ports, mounts) and carries the others over from the version it restarted.
- **Changes waiting.** A service has changes waiting when what is saved now differs from what its running version applied. Changing a value and changing it back means nothing is waiting.
  - A deployment from before this change has no record. For one, variables count as waiting when the service's or environment's variables were saved after that deployment started, and the other groups don't count.
  - Nothing is waiting:
    - while the service has never been deployed (Deploy is already the main action);
    - while a deploy runs;
    - when variables can't be read or a reference is broken; the Variables tab says why.
- **The service page shows it.**
  - Under the header, a banner names what changed: "Variables changed since the last deploy. Redeploy to apply them." With more than one group: "Variables and ports changed since the last deploy. …"
  - The banner has a **Redeploy** button.
  - When only runtime-applied groups changed, the banner also offers **Reload**, with "Reload applies them without rebuilding."
  - The header's Redeploy becomes the filled main button with a small dot, labelled for screen readers "Redeploy (changes waiting)". On a database, it's the header's Deploy.
  - The banner and the highlight go away once a deploy that applies them succeeds.
  - Only people who may deploy the service see the buttons. Others see the banner's words only.
- **Saving says it too.**
  - Saving a service's variables shows "Variables saved. Redeploy to apply them." with **Redeploy now**, which starts the redeploy and opens its log. The page then shows the banner.
  - Ports, Mounts and Build settings say the same in their own words; their existing "Deploy now" becomes "Redeploy now" once the service has been deployed.
  - Saving shared variables says how many deployed services in the environment use them now ("Saved. 3 deployed services get them on their next deploy."). Each of those services shows the banner.
- **The API.** A service's detail answers `pendingChanges: { groups: [...], reloadApplies: boolean } | null`. The Agent reports it and can't start anything because of it.

**Acceptance (32.27)**

- **Credentials.** A runner test fetches a private repository from a server that refuses the header but answers askpass, and from one that takes only the header. Neither the token nor the header appears in the log, in the process arguments, or on disk after the fetch.
- **Refused token.** A control test refuses the first token: the deploy forgets it, gets a new one, waits, and succeeds on the second fetch. When the provider can't see the repository, the failure names the account and the repository and doesn't mention SSH.
- **Port.**
  - An Express-style app with PORT=5000, no EXPOSE and no typed port deploys, and its hostname answers.
  - Its hostname was made by Create URL before this change with port 3000 saved, and the migration clears it.
  - An app that listens on 127.0.0.1 fails with the 0.0.0.0 message, and the old version keeps answering.
  - An app that never listens fails after the wait, and the old version keeps answering.
  - A typed port that differs from where the app listens fails, naming both.
  - These run against a real runner on Docker.
- **Changes waiting.**
  - After a variable is saved on a deployed app, the page shows the banner and the highlighted Redeploy.
  - Redeploy clears them, and so does changing the value back.
  - A Reload clears a runtime-only change.
  - Screenshots at 1280px and 375px, light and dark.

## 32.28 Leftovers and known limits of 1.1 (added 2026-12-09, asked by the owner)

The owner asked to finish the leftovers of 1.1.3-dev and fix the known limits of 1.1.0, apart from the ones that need real servers. This changes 9.6, 10.1, 10.2, 15, 17, 21 and 32.23 where they differ.

### 32.28a Two console leftovers

- **The Domains hostname table never scrolls sideways.** At 1280px, 1024px, 768px and 375px it fits its box with no horizontal scroll, as 21's "phone tables drop less important columns instead of scrolling" asks.
  - From 1024px to 1279px, the DNS and HTTPS states share one column, one under the other.
  - Below 640px, each row shows the hostname with its service under it, and the DNS and HTTPS states as two short lines under that. Actions stay at the row's end. No information is dropped: anything a column held is in the row.
  - A long hostname is cut with an ellipsis and shows in full on hover and focus.
  - Rows keep their height steady: a long note is clamped as today.
- **The "changes waiting" banner lines up with the page below it.** On a tab whose content is narrower than the page (Variables, for example), the banner takes that content's width and left edge, so their edges line up. On the other tabs, it's as today.

### 32.28b A failed port check keeps the app's hostnames

Today, when a deploy replaces an automatic hostname (after an environment's default changed while the runner was away), the old hostname's route, record and row are removed before the port check of 32.27b. If the check then fails, the old version keeps running but has no automatic hostname at all, and the new one has no route.

- **The deploy changes no hostname until the new version passes its check.** It first works out the routes the new version needs, without changing anything, and checks those ports. Only once the check passes does it replace, create or retarget hostnames and write the routes.
  - When the check fails, or the deploy is cancelled during it, every hostname, route and DNS record is as it was before the deploy. The old version keeps serving at its old hostnames.
  - The deploy log's "X was replaced by Y" line comes after the check.
- **A failed deploy saves no service port.** The port a deploy finds (the PORT variable, the image's EXPOSE, or the port the app listens on) is saved only once traffic moves to the new version.
- **A hostname added during the wait keeps its route.** Someone may connect a hostname while the deploy waits for the app to listen. The routes written at the end include it, and nothing removes it as stale.

### 32.28c Hostnames don't name servers

Today a server's label is a slug of its name, so every automatic hostname of an app on it, and its wildcard record, carries the server's name. A member given an app but not its server sees that name in the app's own address.

- **New servers get a random label**: 8 lowercase letters and digits, starting with a letter (for example `k3x9q2ab`), unique in the install, since every server's record sits under the one platform domain. Their wildcard record is `*.<label>.<platform domain>`, as before. The server's name is never part of it.
- **Existing servers keep their labels.** Changing a label would change the wildcard record and every live automatic hostname on that server. The docs say so.
- **What a member sees for a server they weren't given:**
  - the hostnames of their own services, as they are;
  - no wildcard record name, and no server address. The DNS column says the record belongs to another server: "Waiting for another server's DNS record", or the state words when the record is there;
  - "another server" wherever a message names the server: the suggestion to generate a hostname, and the note about a missing record (in the API, the deploy log and the Agent).
  - One exception: adding a domain of their own to their app still shows the server's IPv4, because the A record they create needs it.
- **Zones.** A hostname in a zone always shows the zone's name, because it is the app's address. That's accepted. Elsewhere a zone the member wasn't given still reads "Another DNS zone", as today.
- **Tests.** A member given an app on a hidden server sees its hostname but not the server's name, label-derived record or address anywhere: services, Domains, the deploy log, the Agent and notifications.

### 32.28d Stalled setup runs end on their own

- **A background check ends them.** Every minute, Nearzero ends any setup run that hasn't been heard from for 10 minutes, as 32.23c describes. Nobody has to open the server for this.
  - A run whose job is still waiting for its turn (another setup holds the lane) isn't stalled. Its 10 minutes start when its job starts.
- **The audit records it** as `server.setup-finished`, failed, "Setup stopped reporting.", by Nearzero.
- A run that ended as stalled is never also recorded as finished by its own job when that job returns late.
- The checks done when someone reads the setup view stay as they are.

### 32.28e Deleting a server removes Nearzero from it

Today, deleting a server removes the runner and its credential and leaves the rest: the router, DNS server and BuildKit containers, Nearzero's images and volumes, the firewall rules and Docker plugins setup added, and Nearzero's folders.

- **Deleting a server removes Nearzero from it**, the same way the host uninstaller removes it from a connected server (32.10, 32.23b):
  - Nearzero's containers, volumes, networks and images;
  - the firewall rules and Docker CLI plugins setup recorded adding;
  - the SSH configuration backup, Nearzero's Docker daemon log, and Nearzero's folders and files.
  - Docker itself, the docker group, and anything of the person's own stay.
- **Order.** First the services (when the person chose to delete them, as today). Then the runner removes Nearzero (`server.uninstall`). Then the server's records go.
- **When the runner can't do it** (offline, or too old to know `server.uninstall`), Nearzero signs in over SSH and runs the uninstaller of its own version there.
  - This uses the stored SSH key and the recorded host key only.
  - It never runs on the Nearzero host.
- **When neither works** (the server is gone or refuses), the server is still removed from the workspace. The result says what stayed and the one command to run there: "Couldn't reach <server> to remove Nearzero from it. To remove it later, run this on the server: curl -fsSL https://cdn.nearzero.dev/uninstall.sh | sudo bash".
- **Servers set up before 1.1.0** have no record of what setup added.
  - Plugins their setup log shows Nearzero installed are removed.
  - The firewall rules for 80 and 443 stay, because Nearzero can't tell whether it added them. The result says so, with the commands that close them for the firewall found.
- **The dialog says it first.** "Nearzero removes itself from this server: its router, its files, and the firewall rules and Docker plugins setup added. Docker and anything of yours stay." The services sentence and checkbox stay as today.
- **The result is shown.** Every delete, with or without services, follows the removal view. When it ends, the view says "Server deleted" and lists what was removed and anything that stayed, with why.
- **Never the Nearzero host.** The Nearzero host isn't a server of the workspace, and nothing here touches it. A server that turns out to be the same machine as the Nearzero host keeps everything: the runner and the SSH path both look for the Nearzero control plane's containers on that Docker first and remove nothing when they find them. The result then says: "<server> is also the Nearzero host, so nothing was removed from it."
- The Agent's server delete does the same.

### 32.28f Six smaller limits

- **Build-cache cleanup only matches Nearzero's own caches.**
  - The pack caches older runners left (`pack-cache-nearzero_<app>_<8 hex>-<12 hex>.launch`) are removed only when `<app>` is an app Nearzero ran on that server: a folder under the runner's apps folder, or an app name the control plane passes with `server.uninstall`.
  - A cache whose name matches but whose app Nearzero doesn't know stays, and is listed as kept.
  - Only `.launch` caches match: Nearzero's runners never made `.build` or `.kaniko` ones.
  - The installer's matcher and the shared one stay the same, checked by a test.
- **Editing someone else's notification channel narrows it only when it's repointed.**
  - A channel's person changes only when where it sends changes: its URL, address, chat or key, to a different value. Typing the same secret again changes nothing.
  - Changing its name, events or looks never changes its person, whoever does it. This fixes the docs and code, which disagree today.
  - A save that doesn't repoint the channel keeps its "allow internal addresses" setting and its last failure.
  - **The edit dialog says whose channel it is:** "Sends what <name> may see." It says "Sends what you may see." when it's the viewer's own. When the viewer isn't that person, it adds: "Changing where it sends makes it send only what you may see."
- **Backup notifications name no hidden bucket or endpoint.** When a channel's person can't see a backup's destination, every text of the event passes through the same redaction as the backup run views (bucket and endpoint in path-style and virtual-hosted forms). The destination's bucket and endpoint host join the names that shared Agent chats redact.
- **Test sends are rate limited.** Each person may send 10 test messages an hour and 50 a day, counted across channel tests and server alert tests. A test email sent through the workspace's email counts once per address.
  - Over the limit, the test answers "You've sent a lot of test messages. Try again in <N> minutes." in the dialog, and nothing is sent.
- **Channels and schedules whose person left are visible.**
  - **Removing a member says what stops.** The dialog lists, by name, the notification channels and shared-volume backup schedules that run for that person: "These stop until someone takes them over: …". The removal's audit records them.
  - **On the Notifications page**, such a channel shows "Stopped: <name> left the workspace" with **Take over**.
  - **On the Backups tab**, such a schedule shows the same, with **Take over**.
  - Take over makes the person who confirms it the channel's or schedule's person, without changing anything else. It asks first, for a channel: "This channel sends to where <name> set it. Taking it over sends what you may see there."
  - Only people who may manage that channel or schedule see Take over.
  - Owners and admins get a bell notice when a member is removed and anything stops.
- **Importing from 0.1.x doesn't carry over hostsAllowed.**
  - An import no longer lets a workspace use the Nearzero host.
  - The import's report says: "<workspace> was allowed on the 0.1.x host. Nothing new deploys on the Nearzero host, so that wasn't carried over."
  - Bundles keep being read as before.
  - Workspaces already allowed stay as they are.

**Acceptance (32.28)**

- **Domains table.** Screenshots of the Domains table at 1280, 1024, 768 and 375px, light and dark, show no horizontal scroll, and a browser test checks that the table's box never scrolls sideways at those widths.
- **Banner.** A screenshot of the Variables tab shows the banner's edges lined up with the card below.
- **Port check.** A deploy that replaces an automatic hostname and fails its port check leaves the old hostname, route and record serving the old version, run against a real runner on Docker. A cancelled check does the same.
- **Labels.** A unit test shows a new server's label is random and its name appears nowhere in its hostnames. An access test shows what a member sees on a hidden server.
- **Setup runs.** A run with no heartbeat is ended within 2 minutes of its 10 minutes, without any read. A queued run isn't. The audit has one entry.
- **Server delete.** On a real runner, deleting a set-up server leaves nothing of Nearzero on it and keeps Docker and a container of the person's own. The same holds over SSH when the runner is stopped. An unreachable server is removed from the workspace, and the result names the command.
- **Smaller limits.** Each has a unit test that fails on the old code.

## 32.29 Bugs found before the 1.1.4 release (added 2026-12-09, asked by the owner)

The owner asked for every bug to be found and fixed before the first stable release, 1.1.4 (no `-dev`). Four independent reviews of everything since 1.1.0-dev and a run of the whole test suite found the bugs below. Each fix has a test that fails on the code before it.

### 32.29a Deploys

- **Workers, bots and UDP servers deploy again.** 32.27b fails a deploy when nothing listens, but every app gets an automatic hostname, so an app that never serves web traffic failed every deploy and every Reload, and a new one could never get past its first deploy.
  - Nothing listening fails a deploy only when the version being replaced accepted TCP connections on some port when the deploy began. That keeps the check for a web app whose new version is stuck.
  - When the version being replaced listens on no TCP port, the check is skipped without waiting, and the log says once: "The running version accepts no connections, so the new one isn't checked for a listening port."
  - On a first deploy, or when no previous version runs, the check waits as before. If nothing listens after the wait, traffic moves anyway, the deploy succeeds, and the log says: "Nothing in the new version accepts connections on port 3000, so <hostname> answers Bad Gateway. That's expected for a worker or a bot: remove its hostname on Domains so it isn't given one."
  - A typed port, a hostname's own port, or a loopback-only listener still fails as in 32.27b, since those are always mistakes.
- **A repository the connection can't see gets the clear message.** When the provider says the repository doesn't exist or isn't visible before anything is fetched, the deploy fails with 32.27a's message naming the connection's account and the repository, with the provider's steps. Today that message appears only when access disappears mid-fetch.
- **A private submodule isn't blamed on the main repository.** When git fails while fetching submodules, the deploy isn't retried as a refused token. It fails with: "<repository> was fetched, but its submodule <path or url> couldn't be: the connection <account> can't read it. Give it access to that repository too, or make the submodule public." Old runners keep today's behaviour.
- **Cancel can't leave a failed version running.** Stopping and removing the new container after a failed check, a failed start or a cancel always finishes, even when the cancel lands during that cleanup. For a database, a cancelled deploy removes the new container and starts the old one again, like an application (today the old database stays stopped).
- **A container that stops during the check fails the deploy.** A new container that isn't running when its sockets are read fails like a failed start, instead of skipping the check.
- **A typed port isn't overwritten.** The port a deploy finds is saved only while the service port is still automatic; a port typed during the deploy stays.
- **Saving the port can't take the app down.** If saving the found port fails after traffic moved, the deploy logs it and succeeds; the new version keeps serving.
- **A cancel after traffic moved doesn't mark a serving version cancelled.** Once the routes point at the new version, the deploy finishes: stopping the old version, removing volumes and syncing published ports run to the end, and the deployment ends active. A cancel that lands then logs "Traffic had already moved to the new version, so the deploy finished." The same holds for databases. Likewise, a step after the switch that fails (the old container can't be removed, a volume can't be deleted, the firewall sync fails) is logged as a warning naming what was left behind, and the deployment still ends active.

### 32.29b Servers

- **A delete interrupted by a restart runs again.** When the control plane stops while a delete is removing Nearzero from a server, the delete is retried after the restart. It isn't recorded as "Couldn't reach", and the server's records aren't deleted until the removal has an answer.
- **A server can't be deleted while it's being set up or its runner updated.** The delete answers 409: "<server> is being set up. Wait for setup to finish, then delete it." For a runner update: "<server>'s runner is being updated. Wait for it to finish, then delete it."
- **Nothing new lands on a server being deleted.** While a removal runs, creating a service on that server or moving one to it answers 409: "<server> is being deleted." Deploys to it are refused the same way.
- **Servers set up by 1.1.0-dev count as recorded.** 1.1.0-dev already recorded what setup added, so a delete removes what it recorded and offers no "close these yourself" commands for those servers. Only servers set up before 1.1.0-dev get them.
- **Firewall rules are removed once.** The runner path ran the list of what setup added twice, so an identical rule the person added themselves was deleted by the second pass. The list is used once: the second pass skips firewall rules and plugins already handled.

### 32.29c Access and notifications

- **A server alert test reaches only the tester's channels.** The test goes only to channels its sender may see, and counts every message it sends. One test can't send more than the daily limit: when its messages would exceed what's left of the day's 50, it's refused with the limit message.
- **Shared Agent chats hide a hidden destination's bucket in every form**, using the same boundaries as backup views, so a bucket inside a regional virtual-hosted address is hidden too.
- **The import report always mentions hostsAllowed.** The line about the 0.1.x host is decided after the import picks the install's first workspace, so it appears for every workspace that was allowed on the host and isn't the install's first workspace.
- **Take over answers the truth.** When someone else took the channel or schedule over first, Take over answers 409 "<name> already took this over." and records nothing.
- **Two edits at once can't mix a repoint with old settings.** A channel save applies only if the channel hasn't changed since it was read; otherwise it answers 409 "This channel changed while you were editing it. Reopen it and try again."

### 32.29d Console

- **Long hostname states fit.** In the Domains table, a status label shrinks with an ellipsis, with the full text in its tooltip, so "Waiting for another server's DNS record" never overlaps the next column or scrolls the table. On phones a note gets its own line.
- **A mistyped port is refused.** A service port that isn't a whole number from 1 to 65535 shows "Enter a port from 1 to 65535." and isn't saved. Leaving it empty still means automatic.
- **"Redeploy now" toasts don't go stale.** The toast after saving variables, ports, mounts or build settings goes away when a deploy of that service starts from anywhere, and fades like other toasts after a while. Its log opens the deployment it started, not whichever deploy the page shows.
- **A failed server delete keeps its reasons on screen.** The page refreshes only after the dialog closes, as for a delete that succeeded.
- **The new-application note is right.** The "This repository is private" note shows only when the provider says the repository is private, not when the lookup fails for another reason, and it says "the <kind> connection <account>" rather than "your".

**Acceptance (32.29)**

- Every bullet above has a unit or browser test that fails on the code before its fix.
- A worker that never listens deploys and redeploys on a real runner on Docker, and a web app whose new version never listens still fails its redeploy with the old version answering.
- The whole suite passes: lint, typecheck, every package's unit tests, the 22 browser suites and the 11 Docker suites.

## 32.30 The Agent asks which branch to deploy (2026-12-11)

The owner asked that the Agent ask which branch to deploy instead of taking the default branch on its own. Shipped in 1.2.0.

- **Import from Git (19.7, step 3).** A branch the person named ("deploy acme/web from dev", "branch dev", a /tree/dev link) is used when the repository has it. Otherwise a repository with one branch uses it, and one with several gets a branch picker:
  - "Which branch of acme/web should I deploy?" ("…should I import?" for "just import");
  - the default branch first, with the description "Default branch", then the others in the host's order (up to 200, searchable like every branch list);
  - a named branch the repository doesn't have gets the same picker titled "acme/web has no branch called "dev". Which branch should I deploy?".
- **A pasted link (19.7).** The same rule, for a repository a connected account can see and for a public one: a /tree/ branch the repository has is used, otherwise one branch is used and several are asked.
- **"deploy <name>"** for a repository is the same import, so it asks too. Deploying an existing service asks nothing: its branch is already saved.
- **The model's actions.** `create_app_from_provider` and `create_app_from_git_url` take only a branch the person named or chose. Without one, a repository with several branches creates nothing and answers "Ask the person which branch of acme/web to deploy. Its default branch is main." with the branch list (default first, up to 50). The model asks and acts again with the answer. A repository with one branch uses it.

**Acceptance (32.30)**

- "deploy acme/web" on a repository with main and dev shows the branch picker with main first, marked "Default branch"; picking dev creates the service on dev.
- A repository with only main asks no branch question. "deploy github.com/acme/web/tree/dev" asks none either, for a connected and a public repository.
- A public repository with main and dev pasted as a bare link asks the branch.
- The model's create action on a two-branch repository without a branch creates nothing and returns the branch list; with `branch: "dev"` it creates the service on dev.

## 32.31 GitHub's own mark (2026-12-11)

The owner asked for the real GitHub icon. The console's GitHub mark (Settings → Git providers, the new-application provider cards and anywhere else a provider is drawn) is GitHub's own mark, in the text colour (dark on light, light on dark), not a drawn cat. GitLab, Bitbucket and Gitea keep their marks.

**Acceptance (32.31)**

- The GitHub card on New application and the GitHub row on Settings → Git providers show GitHub's mark in both tones and at phone width.

## 32.32 Readable logs (2026-12-11)

The owner asked for logs that are readable everywhere: apps' colour codes showed as `[32m200[0m`, every runtime line started with a nanosecond timestamp, and runtime logs were green on black.

- **Every log box** draws lines the same way: deploy and build logs, runtime logs (apps and Compose), server setup logs and backup run logs.
  - The colour codes an app writes show as colour, from a 16-colour palette per tone that reads on the box's background. 256-colour and true-colour codes take the nearest of the 16.
  - Bold, dim, italic and underline show.
  - Other escape codes (cursor moves, titles) and control characters go.
  - A line a progress bar redrew shows its last state.
- **Times.**
  - A line that starts with a timestamp shows a short local time in its own dim column: "08:12:27", or "Dec 11 08:12:27" when it isn't from today.
  - The full timestamp is in the time's tooltip.
  - Wrapped text stays beside the time.
- **Levels.** A line that plainly says it's an error or a warning gets a thin red or amber marker and a faint tint. "Plainly" means one of:
  - it starts with a level word ("error", "fatal", "warn"…);
  - it has one in brackets ("[auth][error]");
  - it has one as a `level=` or JSON `"level"` field;
  - it starts with an `…Error:` or `…Exception`, or with Python's traceback line.
  - A path such as `/api/error-reports` doesn't count.
- **Runtime logs** use the same box as every other log (the tone's code background and text colour), not green on black. They keep at most 5,000 lines on screen; Copy and Download keep up to 2 MB.
- **Copy and Download** give plain text: no codes, timestamps in full.
- **The Agent** quotes and reads logs without terminal codes: a failed deploy's last lines, `read_deployment_log` and `read_service_logs`.

**Acceptance (32.32)**

- A request log line with colour codes shows its status in colour, with no `[0m` and no raw timestamp. Its error line is marked. Light, dark and 375px are all checked in a browser.
- The parser has unit tests for colours, escapes, progress redraws, levels and plain text.
## 32.33 Analytics by service (2026-12-11)

The owner asked to see which service each request went to (in place of the Duration column), to filter requests by service, and for a Refresh button that shows when the page was last refreshed.

- **Service column.** The request table's Duration column becomes Service: the name of the service the router sent the request to, linking to its page.
  - The service comes from the names the runner gives a service's routes (`nz-s-<service id>-<hash>`), which the router logs with each request: its service name first, then its router name (an HTTP-to-HTTPS redirect has only the router).
  - A request no service's route matched shows "No service" ("—" from 640 to 1279px, where the Service column stays about as narrow as Duration was, with names cut at 5rem). Its hover text: "No app has this address and path, so the router answered the request itself (usually a 404)." These are mostly scanners hitting the server's IP address.
  - A service that was deleted shows "Removed service", without a link. Services of another workspace show their name to instance administrators, without a link.
  - Someone who isn't an instance administrator only ever sees requests to their own services (32.13), so only those names.
  - Duration stays in the request's detail and in the median and 95th percentile. The detail's Routing section starts with Service (with its project and environment); the router's own names follow as "Router" and "Router's service".
  - Phones: the service has a third line of its own under the time, so it never narrows the request on the first line.
  - Since Analytics covers every project, the column is headed "Project · service" and each name reads that way ("Checkout · checkout-api"), at every width. From 640 to 1279px names are cut at 7rem, so the Request cell stays wide enough for the hostname and the file name's end (32.19). (In 21.14 the method moved into the Request cell, and Client and Server into the row's ⓘ.)
- **Service filter.** A select beside Country (in the toolbar's Filters panel since 35.3, 2026-12-14):
  - "All services", then every service with requests in the range under the other filters, the busiest first, each as "name (project · environment)". "No service" comes last among equals.
  - The service picked stays in the list even with no requests in the range.
  - Every number on the page follows it (stats, chart, busiest hosts, countries, table), and "Clear filters" clears it.
  - The API takes `service=<id>` or `service=none`. Anything else is a 400: "That isn't a service the filter knows. Pick one from the list."
- **Refresh and Last refreshed.**
  - Refresh reads the log again in place, keeping the filters, page and scroll position. Since 35.3 (2026-12-14) it is an icon-only button named "Refresh", with "Last refreshed …" as its description and hover text.
  - Beside it, "Last refreshed 1:42 PM", in the browser's clock, from the time the control plane read the log. After a minute it adds "· 3 min ago" (then hours), updated every 15 seconds.
  - On phones they wrap under the title.

**Acceptance (32.33)**

- Control tests:
  - each request's service from its router names;
  - "No service";
  - "Removed service";
  - the filter by a service, by "none" and in either case;
  - the 400;
  - what the filter offers;
  - a member sees only their own service's name.
- Browser tests, in light and dark at 375 and 1280px:
  - the Service header;
  - a request's service links to its page;
  - "No service";
  - no cell spills and nothing scrolls sideways;
  - the filter narrows the table and the address keeps it;
  - Refresh shows a request that came in since and moves "Last refreshed" on;
  - the detail names the service;
  - a click on the service opens its page.

## 32.34 Show values works while editing (2026-12-11)

The owner found that Show values and Hide values on a service's Variables card did nothing they could see. The card's button only changed the read-only list, which is hidden while the editor is open. The editor had a second Show values button of its own, at its foot, and the two could say opposite things. In the .env text, hiding values hid every character, comments and names included.

- **One choice per card.** The card's Show values (or a shared-variables card's own) covers the list and an open editor alike, so it always does something you can see:
  - Edit opens with values shown when the card shows them, and hidden when it doesn't.
  - The card's button shows or hides the values in the open editor in place, keeping what was typed, the caret and the scroll position.
  - The editor's own Show values button does the same as the card's. Both always say the same thing, and the list under the editor follows, so Cancel shows the list as the button says.
  - Where nothing else covers the editor (no Show values on the card), its own button works on it alone, as before.
- **The .env text hides only values.** Names, `=`, comments and blank lines stay readable. Each value becomes a bar the length of the value.
  - A value runs from after `=` (and any spaces) to the end of its line. One that opens a quote it doesn't close runs on through the line holding the closing quote.
  - A line with no `=` (a name being typed) stays readable.
  - The caret, typing, selection, scrolling and resizing work as before. What is typed into a value is hidden as it is typed.
  - The text box's own characters are drawn transparent over a copy drawn underneath with the same font, padding and border, where the values are bars. Masking the box itself (`-webkit-text-security`) hides every character, so it is no longer used there. The form's value boxes still use it.

**Acceptance (32.34)**

- Unit tests: only the values are hidden; joining the parts gives the text back; an empty value, a comment and a line with no `=` stay readable; a quote left open hides the lines up to the one that closes it.
- Browser tests:
  - the card's Show values, then Edit: the editor opens with values shown, and its own button says Hide values;
  - the card's Hide values hides them in the open editor, and the editor's button follows;
  - in the .env text: the comments and names are readable, the values are bars, the drawn copy starts exactly where the box's text does in the same font, and a value typed while hidden is hidden;
  - the editor's Show values shows them, the card's button follows, and after Cancel the list shows the values;
  - screenshots at 1280 and 375px, light and dark, in test-artifacts/32-34.

## 32.35 Add domain checks the record by itself (2026-12-11)

The owner added the A record for their own domain, but Add domain kept saying it didn't resolve. Check again changed nothing they could see, and the box was hard to read: in Dusk, whole sentences were in the code font and the name broke in the middle of a word. They asked for the check to run by itself and for a clearer design.

- **Why Check again seemed to do nothing.**
  - The dialog checks the name while it is typed, before the record exists. Public resolvers then remember that the name doesn't exist for as long as the zone says (30 minutes for a Cloudflare zone), so later checks kept getting the old answer.
  - The control plane asked every question through one resolver for its whole life, and that resolver keeps the answers it gets: a "doesn't exist" for as long as the zone says, so the server itself went on saying it for up to half an hour, whatever public DNS said by then. Each question now gets a resolver of its own; the only cache left is the control plane's 20 seconds, which Check now and the checks by themselves skip.
  - The control plane also reused an answer for 20 seconds, and the dialog redrew the same words with no sign that it had checked.
- **The check looks where the record is.** When public resolvers don't see the name pointing at the server ("doesn't resolve", another address, or only IPv6), the zone's own nameservers are asked directly. When they have the record pointing at the server, the check says "Points here", adding "Its DNS provider has the record; resolvers that looked it up before may take a few more minutes to see it." Anything else keeps the public answer.
- **It checks by itself.** While the dialog is open on a name that doesn't point at the server yet, it checks again every 15 seconds, looking DNS up again each time (the API's `fresh`). It stops once the name points here, or when the name, the mode or the dialog changes. The generated domain's missing server record checks itself the same way.
- **Check now** (it was Check again) looks again at once. It shows "Checking…" while it runs, for at least 0.4 seconds, so a click is seen to work. The time of the last check moves on even when the answer is the same.
- **The card.**
  - The title "DNS record" with a status pill:
    - Points here (green);
    - Not found yet (amber);
    - Points somewhere else (red);
    - Proxied by Cloudflare (amber);
    - Only an IPv6 record (amber);
    - Couldn't look up DNS (red);
    - Server address unknown (amber).
  - Where to add it: "Add it at your DNS provider, in the records of nearzero.dev. Keep the proxy off (DNS only): Let's Encrypt has to reach this server directly."
  - Type, Name and Value as three labelled fields, the name and the value each with a copy button. On phones they sit one under the other.
  - The name is as DNS providers' forms want it, relative to the zone (`cosmobot`, or `@` for the zone itself), and "Copy record name" copies that. Under it: "Some providers want the full name: cosmobot.nearzero.dev".
  - One plain sentence on what DNS says. While not found: "No A record for cosmobot.nearzero.dev yet. Add the record above at your DNS provider; new records usually show up within a few minutes. Add domain turns on once it points here." Once found: "cosmobot.nearzero.dev points at this server (13.51.16.1). You can add it now."
  - Check now, with "Checked 16:12:03 · checks again by itself every 15 seconds" (the browser's clock). Once it points here, just "Checked 16:12:03".
  - Sentences are in the interface font in every theme; only the name and the address use the code font.
- Add domain still turns on only once the name points at the server (or inside a zone Nearzero runs), as 10.6 says.

**Acceptance (32.35)**

- Control tests:
  - against a DNS server the test runs, which answers "doesn't exist" with a 30-minute SOA as Cloudflare does: a record added after a check that didn't find it is found by the next question, and Check now turns "no record" into "points here" (with one resolver kept for the process, the first fails);
  - the zone's nameservers are asked when public resolvers don't see the name pointing here, and their "points here" wins;
  - a name the nameserver doesn't have either stays "no record";
  - an address that moved to this server counts, but one pointing elsewhere at the nameserver too keeps the public answer;
  - `fresh` looks again instead of reusing the last 20 seconds' answer.
- Console unit tests: each status's pill and words, the zone-run case in the API's words, and "Checked …" with and without "checks again by itself".
- Browser test, against a DNS server the test runs:
  - "Not found yet" with Type A, Name `shop`, the server's address and the copy buttons;
  - the full-name line and the sentence;
  - Add domain off;
  - Check now shows "Checking…" and the time moves on;
  - the sentences aren't in a code font in Dusk or Light;
  - the record added while the dialog is open turns it into "Points here" with no click, and Add domain turns on;
  - nothing spills out of the card at 375 and 1440px in Light, Dark and Dusk, with screenshots.

## 32.36 The repository list says when it's loading (2026-12-11)

The owner asked for a clear loading state in Create a new application's Repository step: after changing the Git account, the list kept the previous account's repositories under a plain "Loading repositories…", with nothing to show it was working. Those repositories could still be clicked, which paired one account's repository with the other account.

- **Another account (and the first load).** The list empties at once: no other account's repository can be picked. In its place, a spinner and "Loading repositories from <account>…", where the account is its login on the host (else its name in Nearzero). The line above the list is empty meanwhile.
- **A search in the same account.** The results stay and can still be picked, dimmed, and the line above says "Searching for "web"…" (or "Loading repositories…" when the search was cleared) with a spinner.
- **A failed load.** The list holds the reason and **Try again**, which loads that account's repositories again.
- Nothing appears for the first 150ms, so a fast answer never flashes. An empty list takes no room. The loading message is a status and the failure an alert for screen readers.

**Acceptance (32.36)**
- In a browser with the repositories answers held back: the first load and an account change show the spinner and whose repositories, with no repository to pick; a search keeps the results dimmed with a spinner above; a failed load shows its message and Try again, which loads again.
- The loading state fits the list's box at 375 and 1280px in Light, Dark and Dusk, with screenshots.

## 32.37 The new-application page keeps the rail (2026-12-11)

The owner reported that on Create a new application the sidebar's expand button jerked and didn't open the sidebar, and asked that it not show on such pages. (On 1.2.0 code it opened in every check: 1024 to 1920px wide, at 2x, on a fresh load, after clicking through from the overview, on the Configure step and in the production build. The page is meant to show the rail only, per 21.10.)

- The new-application page shows the rail, closed, with no expand button, whatever the person chose elsewhere: the form keeps its room.
- Every other rail page is unchanged: the sidebar is as the person left it (the `nz_nav` cookie), with its button. Going to the new-application page from an open sidebar folds it to the rail as any state change does, and coming back opens it again.

**Acceptance (32.37)**
- With the sidebar saved open and saved closed, the new-application page (on its Configure step) shows the 52px rail with no expand button, and the project's overview shows the saved state with its button; a screenshot at 1280px in Dusk.

## 32.38 A release that lands while a tab is open (2026-12-11)

The owner reported that Add user's Show button didn't show the password. Earlier the same day they reported the sidebar button jerking without opening (32.37). Both came after the upgrade to 1.2.0 with a console tab open. The console script's address carries its build, and an in-app page from the new release ran the new script next to the old one. Every click handler then fired twice, so Show, the sidebar button and every other toggle undid themselves.

- The console script runs once per page. When a newer release's script arrives with an in-app page (next to a running one, or on a page already complete when an older release doesn't say it's running), the page loads afresh, once, so the new release takes over. A second fresh load within 10 seconds never happens, so it can't loop.
- Add user's Show button always says what it does next. Generate shows the password and the button says Hide. Opened again, the dialog hides the password and the button says Show.

**Acceptance (32.38)**
- Unit: the decision boots the page's own script; it loads afresh for a second script (marked running, or on a complete page); it never loads twice within 10 seconds and never runs two at once.
- Browser, built console: from a page on one release, an in-app link to a page from the next release (the script under a new address) loads afresh once. This holds both with this release running and with an older one that doesn't say it is. Show then shows and hides; Generate shows and says Hide; reopened, it says Show. On to the Agent page in the same release, nothing reloads, and the sidebar button changes the sidebar and it stays.

## 32.39 The Overview says which server a service runs on (2026-12-11)

The owner asked to see where every service is deployed, at the top with the other facts, and for the container name to lose its background strip.

- An app's and a database's Overview summary card has a Server fact: the server's name and its address, for example "web-1 · 203.0.113.10". A service on the Nearzero machine says "Nearzero host". When the person wasn't given the server, it says "Not shared with you". The fact shows before the first deploy too.
- An app's second row is Container under Domain, then Server and Port at two columns each. A database's second row is Container, then Server. On phones every fact has its own row.
- The container name is in code type with no strip behind it in every theme (the 21.10 strip is gone). A long name ends in an ellipsis with the full name on hover.
- Compose has no summary card; its kept-images line already names the server (33.2a).

**Acceptance (32.39)**
- Browser: an app and a database on a server show its name and address before deploying and while running. While running, the container name has no background (Dark, Dusk, Light). Screenshots of both summary cards at 1280 in the three themes, and at 375 in Dusk.

## 32.40 The Deployments table stays still while durations tick (2026-12-11)

The owner reported that the whole Deployments table shook while a build's duration counted up. The Duration column took its width from its text, so it changed width every second: digits differ in width, and the label lengthens at 10s and at a minute. Service took up the difference, so every column moved.

- Durations use equal-width digits.
- On desktops a ticking duration ("24s so far") holds the room of the widest it reaches within the hour ("00m 00s so far"), so its column, and every other, stays where it is as it counts. The room goes when the deployment finishes, along with its status change.

**Acceptance (32.40)**
- Browser, built console, at 1100, 1280 and 1440px: with two building deployments, one crossing ten seconds and one crossing a minute, no column header moves or changes width over 7 seconds while both tick. A screenshot at each width in Dark.

## 32.41 Clean up the Nearzero host now (2026-12-11)

The owner asked for a button in Settings that wipes old unused images, caches and other leftovers from the machine Nearzero runs on, without touching anything active or any data.

- About Nearzero's "The Nearzero host" card has **Clean up now** under the daily Docker cleanup switch, for instance administrators (owners and admins of the first workspace).
- It asks first, in a dialog that says what goes and what stays:
  - **Removed:** images no container uses (old builds, earlier Nearzero versions, images pulled for builds, and unused images other software pulled), Docker's build cache and the app builder's cache. The next build of each app takes longer.
  - **Kept:** every container, running or stopped, and the images it uses; versions kept for rollback; every volume and database with its data; Nearzero's own settings and logs.
  - It waits for deploys on the machine to finish, and deploys wait for it.
- Confirmed, it runs the daily cleanup's job at once: the same `system.prune` (unused images except Nearzero's labelled ones, build cache, Railpack's cache), never volumes, containers or networks. The button says "Cleaning up…" until it ends, then a toast says what it freed, or why it failed, and the "Last run" line follows. A page opened meanwhile follows it too. A second click while one waits or runs starts nothing.
- It doesn't count as the day's run: the 23:50 cleanup still comes, and only that sends the "Docker cleanup" notification. Starting one is audited (`server.docker-cleanup-started`). A deploy queued behind any cleanup now says "a Docker cleanup is running", not "the daily…".
- `POST /servers/:id/docker-cleanup/run` works for servers too (with the right to add and remove servers); only the host has the button for now.

**Acceptance (32.41)**
- Control: a member is refused; with a deploy going on, the cleanup waits, then runs once; a second start adds no job; the prune asks for unused images, build cache and the rollback label; a leftover image goes, the running service's image and a labelled version stay; the day's record and the notifications are as before; it is audited.
- Runner, real Docker (Docker-in-Docker): with nginx and the router running, a stopped container, a volume holding a file, a labelled rollback version, a leftover build and an unused image, the prune removes the leftover build and the unused image and leaves no reclaimable build cache. The running containers still run, the stopped one and its image are still there, the rollback version stays, and the volume's file reads the same.
- Browser: the dialog lists what goes and what stays; Cancel starts nothing; confirmed, the button says "Cleaning up…" and is disabled, then a toast says what it freed, the button comes back and the "Last run" line says what it freed. Screenshots of the dialog and the card while running and done.
