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

**Restarts are never automatic.** When updates need a restart to take effect (a new kernel, say), the server says so (46.3), and the person restarts it when it suits them.

**Uninstalling Nearzero** (`nearzero uninstall`, or deleting a server) removes the timer, the service, its script and both files: the server goes back to its own update settings. unattended-upgrades stays installed.

## 46.3 What people see

**The server window's Security tab**, first group "Security updates", above the Security audit:
- **Switch** "Install security updates automatically" with "Every day, from <system>'s own update sources. The server never restarts by itself and Docker is never updated, so apps keep running." People who may add and remove servers change it (the host: instance administrators); others see it read-only. Toasts: "Automatic security updates are on for <server>." and "Automatic security updates are off for <server>."
- **Where it stands**, from the last check, one line each:
  - "Up to date", or "N security updates waiting" ("1 security update waiting") with up to 6 package names and "and N more".
  - "N other updates available" ("1 other update available") when there are any. They aren't security fixes, or they are Docker's, so they wait for the person.
  - "Restart needed to finish updates", and "Restart the server when it suits you: its apps stop for a minute or two. Use the provider's console, or run sudo reboot in Terminal."
  - "Updates last installed <time ago>", when the server says.
  - "Checked <time ago>" ("Checking…" while one runs, "Not checked yet" before the first) and **Check now**.
  - A server not set up yet says "Checked once the server is set up." and has no Check now; the API answers 409 "Set up <server> first: its security updates are checked once it's ready."
- **Update now**, when security updates are waiting, for the people who may change the switch. It asks first, inline: "Install N security updates on <server> now?" with "Apps keep running: Docker isn't updated and the server doesn't restart. It usually takes a minute or two." and **Install updates** and **Cancel**.
  - While it runs the button says "Installing updates…" and is disabled; a window opened meanwhile follows it.
  - Then a toast: "Installed N updates on <server>." (N counts every package it changed, libraries pulled in included; "Nothing to install: <server> is up to date." when nothing was left), or "Updates on <server> failed: <its last line>". The output stays under "Show the output" until the next run.
- **When a check can't run:** "Couldn't check <server>: <reason>", for example "its runner isn't connected", "the user deploy needs passwordless sudo", or "update its runner, then check again" (a runner too old to run scripts).
- **When the tab can't be read** (Nearzero didn't answer): "Couldn't read <server>'s security updates: <reason>", with **Try again** in place of Check now. The switch isn't shown, since what it stands at isn't known.
- **Unsupported systems** see only the line from 46.1.

**The Servers page:** a card shows, beside its readiness badge, the first of these that applies:
- "Restart needed", until the server has restarted;
- "N security updates waiting", when automatic installs are off, or one of them has waited more than 2 days (each package counts from the check that first found it).

The line is the theme's warning colour, under the card's other lines, never cut short.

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

**Notification:** a new event, **Server needs a restart** (`server.restart-needed`, short label "Server restarts"), when a check first finds that a server needs a restart to finish its updates. Its message, "<server> installed updates that finish with a restart. Restart it when it suits you: its apps stop for a minute or two.", names the server and the packages. It is sent once, until a check finds the restart done. The 0.1.x webhook body gets its own type, `server-restart-needed`, with `serverName`.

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
- **Real Debian and Ubuntu (containers):**
  - Turning on installs unattended-upgrades and writes the file. `apt-config` then shows daily installs, no restart and every Docker package left out, also when a file of the owner's (`99local`) says otherwise.
  - Turning off sets installs to 0, even with the system's own file saying 1.
  - The check reads them as on and off, and says when only the system's own setting is there.
  - Update now runs unattended-upgrade and succeeds, and the check after it finds nothing waiting.
  - The runner's script refuses a user without passwordless sudo and runs with it.
- **Browser** (e2e/security-updates.e2e.ts, a pretend runner answering as Ubuntu):
  - The Security tab's first look checks the server and turns them on; the group shows the switch, where the server stands and Check now.
  - Update now asks first, and Cancel installs nothing; Install updates ends in the toast, "Restart needed" and the output.
  - A server card shows what waits, then "Restart needed"; the notification is sent once.
  - The switch turns them off and on again on the server.
  - Light, Dark and Dusk at 375 and 1440px, nothing wider than the screen.
