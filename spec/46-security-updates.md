# 46. Security updates (2026-12-23)

The owner's request after 1.4.7: servers keep themselves patched. Every server installs its system's security updates by itself each day, Nearzero shows where each one stands, installs them at once when asked, and never restarts a server or updates Docker by itself, so apps keep running.

## 46.1 Which systems

- **Debian, Ubuntu and their derivatives** (Raspberry Pi OS among them): the system's own unattended-upgrades, from the update sources it already allows.
- **Fedora, Red Hat Enterprise Linux, Rocky, Alma, Oracle Linux and Amazon Linux 2023** (dnf, with systemd): a daily timer of Nearzero's that installs the updates the system marks as security fixes.
- **CentOS Stream** marks no updates as security fixes: "CentOS Stream doesn't mark which updates fix security issues, so Nearzero can't install only those. Install updates with dnf."
- **A dnf system without systemd** (a container, say): "Automatic security updates need systemd, which <system> doesn't run here. Install updates with dnf."
- **Anything else** (SUSE, Arch, Alpine, Amazon Linux 2): "Automatic security updates aren't available on <system> yet. Install updates with its package manager."
- On all of these there is no switch and no Update now; the line says why.

## 46.2 What Nearzero turns on

On by default (owner's decision, 2026-12-23):
- **New servers:** setup gains a last step, 16 "Turn on automatic security updates". It never fails setup: when it can't finish, the log says "Automatic security updates skipped: <reason>" and setup goes on. Its note on success: "Automatic security updates are on: every day, without restarting the server or updating Docker." A server whose updates were turned off before setup ran gets them off: "Automatic security updates are off for this server, as chosen on its Security tab."
- **Setup runs from before step 16** list it as skipped, "This step came after this run.", when they succeeded; a failed one lists it waiting, like the other steps it never reached.
- **Servers set up before this, the Nearzero host included, and servers that joined with the join command:** the first check after the upgrade (46.4) turns them on.
- Someone who turns them off keeps them off, on that server, until they turn them on again. The switch can be set before a server is set up; setup's step 16 then follows it.
- **Nearzero's own settings win.** A server whose system turned automatic installs on by itself (Ubuntu does) gets Nearzero's file all the same, so Docker stays out; a check that finds the system's setting without Nearzero's file writes it, on or off as chosen.

**On Debian and Ubuntu:**
- unattended-upgrades is installed when it's missing.
- Nearzero writes `/etc/apt/apt.conf.d/zz-nearzero-security-updates`. apt reads those files by name and the last one wins, so it wins over the system's own and over any numbered file the owner added:
  - package lists refresh and updates install once a day;
  - the server never restarts by itself (`Unattended-Upgrade::Automatic-Reboot "false"`);
  - Docker and what it runs on are never updated: docker-ce, docker-ce-cli, containerd.io, docker-buildx-plugin, docker-compose-plugin, docker-ce-rootless-extras, docker.io, containerd and runc.
- Where apt's daily jobs were switched off (`APT::Periodic::Enable "0"`, or their timers disabled or masked), turning automatic installs on switches them on again.
- Which updates install is the list unattended-upgrades already has: on Ubuntu the release's security updates, on Debian its security updates and point releases. Nearzero doesn't change that list.
- Where needrestart is installed (Ubuntu), `/etc/needrestart/conf.d/52nearzero.conf` keeps it from restarting Docker, containerd and Nearzero's runner after an update.

**On the dnf systems:**
- Nearzero writes `/usr/local/lib/nearzero/security-updates` and a systemd service and timer, `nearzero-security-updates`. The timer runs once a day at 06:00 server time plus up to an hour at random, and catches up after the server was off.
- It runs `dnf -y upgrade --security`, leaving out the same Docker packages (docker-ce, docker-ce-cli, docker-ce-rootless-extras, containerd.io, docker-buildx-plugin, docker-compose-plugin, docker, docker-cli, moby-engine, containerd and runc).
- **On Amazon Linux** it adds `--releasever=latest`, and so does the check: a server there stays on the release it was made from, whose repositories never change, and fixes come only in later releases.

**Turning them off:**
- Debian and Ubuntu: the same file says `APT::Periodic::Unattended-Upgrade "0"`. Package lists still refresh daily, so the check stays current, and the no-restart and Docker rules stay.
- dnf: the timer is stopped and disabled.

**Restarts are never automatic.** When updates need a restart to take effect (a new kernel, say), the server says so (46.3), and the person restarts it with Restart when it suits them (46.7).

**Uninstalling Nearzero** (`nearzero uninstall`, or deleting a server) removes the timer, the service, its script and both files: the server goes back to its own update settings. unattended-upgrades stays installed.

## 46.3 What people see

**The server window's Security tab**, first group "Security updates", above the Security audit. From the top:
- **Where it stands**, from the last check: one line each for what went wrong, what goes on now and what waits for the person, in that order, each with an icon, its title, one sentence when there is more to say, and the one button that helps. "Up to date" stands alone.
  - "N security updates waiting" ("1 security update waiting") with up to 6 package names and "and N more", and **Update now**.
  - "Restart needed to finish updates", with **Restart** (46.7).
  - The buttons are for the people who may change the switch.
- **Switch** "Install security updates automatically", with "Every day, from <system>'s own update sources. The server never restarts by itself and Docker is never updated, so apps keep running." behind its ⓘ. People who may add and remove servers change it (the host: instance administrators); others see it read-only. Toasts: "Automatic security updates are on for <server>." and "Automatic security updates are off for <server>."
- **Facts**, one row each, the name at the left and the value at the right:
  - **Other updates**, when there are any: "4 available". They aren't security fixes, or they are Docker's, so they wait for the person, as its ⓘ says.
  - **Last installed**, when the server says.
  - **Last checked**: how long ago, the full date on hover, and **Check now**. A server not set up yet has neither: the line above says "Checked once the server is set up", and the API answers 409 "Set up <server> first: its security updates are checked once it's ready."
- **Update now** asks first, in a small dialog over the window: "Install N security updates on <server> now?" with "Apps keep running: Docker isn't updated and the server doesn't restart. It usually takes a minute or two." and **Install updates** and **Cancel**.
  - While it runs the line says "Installing updates…"; a window opened meanwhile follows it.
  - Then a toast: "Installed N updates on <server>." (N counts every package it changed, libraries pulled in included; "Nothing to install: <server> is up to date." when nothing was left), or "Updates on <server> failed: <its last line>". The output stays under "Show the output" until the next run.
- **When a check can't run:** "Couldn't check <server>", and why under it, for example "Its runner isn't connected.", "The user deploy needs passwordless sudo." or "Update its runner, then check again." (a runner too old to run scripts).
- **When the tab can't be read** (Nearzero didn't answer): "Couldn't read <server>'s security updates", why under it, and **Try again**. The switch and the facts aren't shown, since what they stand at isn't known.
- **Unsupported systems** see only the line from 46.1.

**The Servers page:** a card shows, beside its readiness badge, the first of these that applies:
- how a restart made here went, while it runs or when something is still down after it (46.7);
- **Restart to finish updates**, a button that asks first (46.7), until the server has restarted; people who may not restart it read "Restart needed";
- "N security updates waiting", when automatic installs are off, or one of them has waited more than 2 days (each package counts from the check that first found it).

The line is in the theme's warning colour, at the foot of the card with the button at its right, never cut short.

## 46.4 Checks

- A check only reads: the system, whether automatic installs are on, the security updates waiting and their packages, how many other updates wait, whether a restart is needed and which packages asked for it, and when updates last installed automatically.
- It runs on the server through its runner, as root (`sudo -n` for a server set up as another user), so the Nearzero host is checked the same way.
- **Automatic installs are on** when the setting says so and the jobs that carry it out are enabled too.
- **Security updates on Debian and Ubuntu** are the packages whose newest version comes from a security source, and those whose newest version is an ordinary update with a security version, newer than the one installed, behind it: that one still installs.
- **A restart is needed** when the system says so, or when a newer kernel of the running one's kind is installed. Kernels for other hardware (a Raspberry Pi has one for each board) don't count.
- **When updates last installed** comes from the system's own log, which is in the server's time zone; it is shown in the visitor's.
- **When:**
  - once a day for every ready server (6 hours after one that failed), from an hourly tick, and at the next tick when a server made the restart its last check asked for;
  - right after setup;
  - when the Security tab opens and the last check is more than an hour old;
  - after Update now or a change to the switch;
  - and with Check now.
- The first check of a server with no choice recorded turns automatic installs on (46.2), then reads.
- **A restart that was made** shows from the server's own uptime: once it started after the check that asked for the restart, the card and the Security tab stop asking, without waiting for the next check.
- A check is kept per server, newest only. Removing a server removes it.

**Notification:** a new event, **Server needs a restart** (`server.restart-needed`, short label "Server restarts"), when a check first finds that a server needs a restart to finish its updates. Its message, "<server> installed updates that finish with a restart. Restart it from the Servers page when it suits you: its apps stop for a minute or two.", names the server and the packages. It is sent once, until a check finds the restart done. The 0.1.x webhook body gets its own type, `server-restart-needed`, with `serverName`.

## 46.5 Installing now

- `POST /servers/:id/security-updates/run` installs the security updates waiting, by the same rules as the automatic ones:
  - Debian and Ubuntu: `unattended-upgrade`;
  - dnf: `dnf -y upgrade --security` without the Docker packages.
- It waits up to 5 minutes for another package job on the server (the daily one, say), then starts.
- On Debian and Ubuntu it first writes Nearzero's file when it isn't there, with the setting the server has, so Docker stays out even on a server never checked.
- **Not before setup:** 409 "Set up <server> first: its security updates are checked once it's ready."
- **One at a time per server:** 409 "Security updates are already being installed on <server>."
- **Not during setup:** 409 "Setup is running on <server>. Try again when it ends." An install that was waiting its turn when setup started waits for setup to end.
- **Setup waits too:** it replaces the runner that installs the updates, so starting it while they install is refused with 409 "Security updates are already being installed on <server>."
- **Time limit:** 30 minutes.
- A check follows every run, one that failed or was cut off included.

## 46.6 API and audit

- `GET /servers/:id/security-updates`: `{ updates: SecurityUpdatesView }`.
- `PUT /servers/:id/security-updates` with `{ automatic: boolean }`.
- `POST /servers/:id/security-updates/check`.
- `POST /servers/:id/security-updates/run`.
- `host` works as the id, for instance administrators.
- **Rights:** reading needs `server.see`, everything else the server's "Add and remove servers" right (the host: instance administrator).
- **Audit:** `server.security-updates-changed` (with `automatic`) and `server.security-updates-started`.

## 46.7 Restarting a server (2026-12-25)

The owner's request: a person who sees "Restart needed" can't always reach the server's own console, so Nearzero restarts it, asks first, and makes sure every service runs again.

**Where:** Restart on the Security tab and Restart to finish updates on the server's card, both only while a restart is needed. Both open the same small dialog:
- "Restart <server>?" with "Its apps stop for a minute or two. Nearzero then checks that every service is running again and starts any that isn't." and **Restart** and **Cancel**.
- The Nearzero host has no card, so its restart is in the API only.

**Refused, with nothing restarted (409):**
- before setup, during setup, while its runner is being updated, and while the server is being deleted;
- while security updates install: cutting that off can leave packages half installed;
- while a deploy, a task run, a backup, a restore or a Docker cleanup runs there: "A deploy is running on <server>. Try again when it ends."
- while it already restarts: "<server> is already restarting."
- when its runner isn't connected: "<server> isn't connected to Nearzero, so it can't be restarted from here. Restart it in your provider's console."

**What happens:**
1. Nearzero notes which containers of its services run, and whether each is healthy. Services someone stopped aren't among them, so they stay stopped.
2. On the server, as root: it checks that Docker and the runner start by themselves at boot and turns that on where it is off, then restarts the server a few seconds later, so the answer still arrives. A server with no init system (no systemd or OpenRC) isn't restarted: nothing would start there again.
3. From then until the end, new work for the server waits: deploys, task runs and backups stay queued ("<server> is restarting"), and other commands wait for as long as a restart can take. What already runs there gets up to 2 minutes to end first. A picture of an app for its card (43) isn't waited for: its browser can take minutes to download, and the next deploy takes a new picture.
4. It waits up to 15 minutes for the server's runner to connect from a new boot. The boot is told by the kernel's boot id and the start of process 1, never by the clock.
5. It waits for what ran before to run again, and be healthy again where it was. Whatever is still down after 20 seconds is started, a stack's services in the order they depend on each other: a Compose file without a restart policy doesn't come back by itself. One that goes down again is started up to 3 times, 30 and then 90 seconds after the last try. Swarm starts its own. A service stopped or deleted meanwhile is left alone.
6. After at most 5 minutes it records how it went, and a security check follows. Time Nearzero itself was away doesn't count: the 5 minutes start again when it is back.

Containers Nearzero doesn't manage follow their own restart policy.

**The host:** Nearzero stops with it. When it is back, the same job goes on from step 4.

**A server that comes back later than 15 minutes** still gets steps 5 and 6 when its runner connects.

**What people see:**
- While it goes, the card's badge and the Security tab say "Restarting", and the tab says which part: "Restarting <server>…", "Waiting for <server> to come back…", "Checking that its services are running…".
- Everything runs: a toast, "<server> restarted. Its 6 services are running." ("Its service is running." for one, "<server> restarted." with none), and the card has no line.
- Something is still down: "<server> restarted, but Shop API isn't back up." ("Shop API and 2 more aren't back up."), in the danger colour on the card and the tab, and as a toast that stays. The line goes as soon as those services run, or after the next restart. A service the person may not see is neither named nor counted (32.13).
- It didn't come back: "<server> hasn't come back after its restart. Check it in your provider's console."
- It couldn't be restarted: "Couldn't restart <server>: <reason>".

**API:** `POST /servers/:id/restart` (202, `{ updates }`), `host` for the host. The right is the server's "Add and remove servers" (the host: instance administrator). `SecurityUpdatesView` and the server list carry `lastRestart`: how the last restart goes or went, or null.

**Audit:** `server.restart-started`, by the person, and `server.restart-finished`, by Nearzero, with what it had to start and what is still down.

**Acceptance (46)**
- **Control:**
  - The scripts match the system: apt, dnf, or nothing for the others.
  - The check's output reads into the view, for each system, including restart, other updates and an unreadable answer.
  - The first check of an undecided server turns them on; one turned off stays off.
  - A second Update now while one runs is refused, and so is one during setup, or setup during one.
  - Which kernels ask for a restart: Debian, Ubuntu, Raspberry Pi, the Red Hat family and Amazon Linux names.
  - A security fix behind a newer ordinary update counts; Docker's updates never count as security.
  - The 2 days count from the package that has waited longest.
  - A member is refused changes, and a check of the host needs an instance administrator.
  - The restart notification is sent once.
  - A restart (46.7) is refused in each of the cases above, and by a member without the right.
  - What ran before runs after: a container that stayed down is started, one stopped on purpose isn't, a stack starts in order, and a Swarm service counts by its new containers.
  - A runner that only reconnects, from the same boot, isn't taken for a restart.
  - Nearzero stopping in the middle of it goes on where it was, and never restarts the server twice.
  - Task runs and backups asked for meanwhile wait and then run; a service stopped or deleted meanwhile isn't started.
  - A service that can't run again is named, and one the person may not see is neither named nor counted.
- **Real Debian and Ubuntu (containers):**
  - Restart shuts a real Ubuntu server down. Once it is back, its apps answer again, one that Docker left down included.
  - Turning on installs unattended-upgrades and writes the file. `apt-config` then shows daily installs, no restart and every Docker package left out, also when a file of the owner's (`99local`) says otherwise.
  - Turning off sets installs to 0, even with the system's own file saying 1.
  - The check reads them as on and off, and says when only the system's own setting is there.
  - Update now runs unattended-upgrade and succeeds, and the check after it finds nothing waiting.
  - The runner's script refuses a user without passwordless sudo and runs with it.
- **A real server (container with systemd):** the script restarts it, the runner comes back from a new boot, an app comes back by itself, and a stack with no restart policy is started again.
- **Browser** (e2e/security-updates.e2e.ts, a pretend runner answering as Ubuntu):
  - The Security tab's first look checks the server and turns them on; the group shows the switch, where the server stands and Check now.
  - Update now asks first, and Cancel installs nothing; Install updates ends in the toast, Restart and the output.
  - A server card shows what waits, then Restart to finish updates; the notification is sent once.
  - Restart asks first, Cancel restarts nothing, and the card and the tab follow the restart to its toast.
  - The switch turns them off and on again on the server.
  - Light, Dark and Dusk at 375 and 1440px, nothing wider than the screen.
