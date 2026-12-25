# Setting servers up over SSH (M6)

Endpoints and behavior for setting a server up over SSH, the setup validation, the security audit, the daily Docker cleanup and deleting a server with its services. Implements spec 09 (9.2 host keys, 9.3, 9.4, 9.5 in the dialogs, 9.6), 14.4, 15.3 (the "Docker cleanup" event), 22.5, 23.1 ("Scripts are safe to feed on standard input"), 23.6, 24 G13 and 25 D1 option C: SSH bootstraps and repairs a server, the runner does everything after. Conventions are those of [`identity.md`](identity.md); servers as records are in [`servers.md`](servers.md), the runner's link in [`../runner-protocol.md`](../runner-protocol.md).

Code: `apps/control/src/server-setup/` (`ssh.ts` the SSH client, `connection.ts` signing in, `parse.ts` reading answers, `scripts.ts` every script sent to a server, `pins.ts`, `runner-binaries.ts`, `job.ts` the setup job, `runs.ts`, `log.ts`, `validation.ts`, `audit.ts`, `cleanup.ts`, `removal.ts`, `routes.ts`, `settings.ts`), shared words and shapes in `packages/shared/src/server-setup-rules.ts`, migration 0400. Console: `components/servers/ServerSetupDialogs.astro`, `client/server-setup.ts`, `styles/server-setup.css`.

## Signing in

- The control plane's SSH client is `ssh2` (MIT). The server's private key is opened from the database for one connection and kept in memory only; only the key is offered (no passwords, no keyboard-interactive).
- **Host key.** Every connection reports the server's host key fingerprint (`SHA256:…`, as `ssh-keygen -l` shows it). The first connection records it on the server (`hostKeyFingerprint`), and the log says to compare it with the provider's console. A recorded fingerprint must match; a different one is refused ("This server's host key changed…"). With `NEARZERO_SSH_STRICT_HOST_KEY_CHECKING=true` (install setting) a server whose key wasn't recorded or trusted is refused before signing in, showing the key it presented; **Trust this host key** records it.
- **Timeouts.** 20 s to connect, keep-alives every 10 s, a timeout on every command (10 minutes by default, up to 30 for Docker and the builders).
- **First command.** `echo ::nz-ok::`. A cloud image that refuses the user answers with its own message and runs nothing; "Please login as the user "ubuntu" rather than the user "root"" becomes the wrong-user failure with `suggestedUser`.
- **sudo.** Users other than root need passwordless sudo, checked with `sudo -n true` (never a prompt). Every step then runs through `sudo -n`.

Failures (`failure.kind`, `failure.message`): `key_rejected` ("Couldn't connect to your server — the SSH key was not accepted." with hints), `unreachable` ("Couldn't connect to your server at <address>:<port> (<cause>). The address or port may be wrong, a firewall may block SSH from Nearzero, or the server may be off."), `wrong_user` (`This server does not allow logging in as "root". It asks for the user "ubuntu": change the server's SSH user to "ubuntu" and run setup again.`), `sudo_missing` (`The user "X" needs passwordless sudo for setup. On the server, run: echo 'X ALL=(ALL) NOPASSWD:ALL' | sudo tee /etc/sudoers.d/X, then run setup again.`, with `fixCommand`; variants when sudo isn't installed or wants a terminal), `host_key_unknown`, `host_key_changed`, `unsupported_system` (the spec's sentence; also for CPUs other than amd64 and arm64), `no_control_address` (the install has no address servers can reach), `nearzero_unreachable` (below), `reach_unchecked` (below), `step_failed`, `validation_failed`, `stalled` (also "Setup stopped reporting.", below), `internal`.

## The server must reach Nearzero, checked first (spec 32.14)

Right after signing in and reading the system, before anything is installed or uploaded (bash on Alpine included), setup checks from the server that the address its runner will use answers: a TCP connection with a 5-second timeout to the runner link's host and port (`reach.ts`), then, if that fails and the install has one, to Nearzero's own link port, which the runner falls back to. It runs as the SSH user under `sh`, sends nothing on the connection, and uses only what every supported system has before setup adds anything:

- **bash's `/dev/tcp/<host>/<port>`** where bash is installed: every supported system except Alpine has bash from the start (essential on Debian, Ubuntu and Raspberry Pi OS; the login shell on the Red Hat family, Fedora, SUSE, Arch and Amazon Linux). `/dev/tcp` is a feature of bash itself, not a file, so it isn't in the `sh` some systems use (dash on Debian and Ubuntu, BusyBox ash on Alpine); the check starts bash for it.
- **BusyBox `nc -z -w 5 -- <host> <port>`** where there is no bash (Alpine's base system), and where bash was built without `/dev/tcp` (its redirection then names a file `/dev/tcp/…` that doesn't exist): the check falls back to `nc` (spec 32.23c).
- **`timeout 5`** around either (GNU coreutils, or BusyBox on Alpine), with a plain-sh sleep-and-kill watchdog if it is missing.
- The server's own `getent hosts` reads what a name resolves to there, for the message.
- The cause is read from everything the tool said (its last five lines), not only its last line: bash says why a name couldn't be looked up ("Name or service not known" with glibc, "Name does not resolve" with musl) before it says `/dev/tcp/…: Invalid argument`, and a lookup failure on any line is the cause. BusyBox `nc` ("bad address"), OpenBSD netcat, netcat-traditional ("Unknown host") and Nmap's ncat ("Could not resolve hostname") are read the same way.

Checked against minimal images of Debian 12 and 13, Ubuntu 22.04 and 24.04, Fedora 42, Rocky, Alma, Oracle Linux and CentOS Stream 9, Amazon Linux 2023, openSUSE Leap 15.6, Arch and Alpine 3.22: all have bash and `timeout` except Alpine, which has BusyBox `nc` and `timeout`.

A loopback address that answers (a tunnel on the server) passes. When nothing answers, setup stops at once with `failure.kind: "nearzero_unreachable"`, uploads nothing, and the message names the address and gives the reason by its kind, ending with what to do:

- loopback: "Setup stopped before installing anything: this server couldn't reach Nearzero at https://127.0.0.1:3443 (TCP 3443: the connection was refused). 127.0.0.1 is this server itself, not the Nearzero host, so the runner would never connect. If a tunnel on this server should forward 127.0.0.1:3443 to Nearzero, start it; otherwise give Nearzero a domain under Settings → Domain, or its public IP address by running the install command again on the Nearzero host. Then run setup again."
- private, shared (100.64.0.0/10) or link-local: "… <host> is a private address, so this server must be on the same network as the Nearzero host to reach it. Put this server on that network (or join the two with a VPN), or give Nearzero a domain …, then run setup again."
- public: "… A firewall or security group is blocking TCP <port>, or nothing answers there. Allow <port>/tcp from this server in the Nearzero host's firewall and in its cloud provider's security group, then run setup again."
- a name the server can't look up: "… This server couldn't look up <name>. Check that the domain's DNS record exists and that this server's DNS settings work, then run setup again."

A name goes by the address the server resolved it to; one it resolved to nothing Nearzero can place reads as public.

When only Nearzero's own link port answers, setup goes on, and the log says "This server doesn't reach <host>:<port> (<why>); it reaches Nearzero's own link port at <url>, which the runner uses instead." It does: step 6's `nearzero-runner enroll` joins at the runner's address first and, only when that gives no answer at all, at the link port written beside it (`NEARZERO_CONTROL_FALLBACK_URL`, pinned to its certificate's fingerprint as the runner's connection pins it), saying "Joined Nearzero as "<server>" through its link port at <url>, as <address> didn't answer."; the link port serves `POST /api/v1/runner/enroll` like every `/api/v1/runner/` route, and the runner's connection moves to the same port after five failed attempts at its address (C4-06).

When the check itself can't run on the server, setup stops there too, with `failure.kind: "reach_unchecked"`, and never goes on unchecked (spec 32.23c): "Setup stopped before installing anything: it couldn't check that this server reaches Nearzero at <url>, because <why>. <what to do>", where the reason is that the check couldn't be saved in the server's temporary folder (`/tmp` full or read-only), that the server has neither bash nor nc, that its bash has no `/dev/tcp` and it has no nc, or that the check gave no answer.

**Where servers reach Nearzero.** `GET /servers/control-address` (who may add servers) → `{ controlAddress: ControlAddressView }`, and `SetupView.controlAddress` carries the same:

```ts
interface ControlAddressView {
  url: string | null;      // the runner link's origin; null when setup would give a server none
  host: string | null;
  kind: "loopback" | "private" | "shared" | "link_local" | "public" | null;   // a name: what it points to, or null
  line: string;            // "Servers reach Nearzero at https://…"
  warning: string | null;  // loopback, private, shared or link-local: why, and what to do
}
```

A host name goes by what the Nearzero host's resolver says it points to (spec 32.23c), within 2 seconds: when every address it has is loopback, private, shared or link-local, `kind` is that and the warning says so ("nz.internal points to 10.0.0.5, a private address: …"); a name with a public address, or one that can't be looked up, has no warning.

Add server and the setup dialog's Setup tab show the line and the warning (`components/servers/ControlAddress.astro`).

## Scripts

Every script sent to a server is generated in `scripts.ts`, so the rules hold for every system:

- It travels on standard input to `sh -c 'umask 077; f=$(mktemp …); cat > "$f"; [sudo -n --] bash "$f" </dev/null; …'`: saved to a private temporary file, run from it with standard input from `/dev/null`, and removed. Each script also starts with `exec </dev/null`. No step can read what follows it.
- Steps run under bash with `set -eEuo pipefail` and an ERR trap that prints the failed command and its exit code, so every command's status is checked. Only the facts probe and the bash bootstrap run under plain sh (Alpine has no bash at first; setup installs it).
- Options BusyBox lacks are avoided (`status=none`, `sed -r`, `grep -P`, `xargs -r`, `date -d`, `stat --…`); package managers run non-interactively. `apps/control/test/server-setup-rules.test.ts` checks all of this, and that every script parses, for every supported family, init system and user.
- Steps print `::nz-doing::` (what they are doing: the reason in a failure), `::nz-note::` and `::nz-skip::`; the log shows them as plain lines.
- Secrets (the join token, credentials, keys) are cut out of every log line before it is stored.

A failed step reads: `Setup stopped at step N (<title>): <reason>. Cause: <last error line or the failed command> (exit code X)`. A failure setup decides itself (a port taken, the runner not connecting) reads `Setup stopped at step N (<title>): <reason>.`

## The steps

Before the steps: connect, record the host key, check the user, check sudo, read the facts (system, architecture, C library, init system, memory, disk, swap, Snap), refuse unsupported systems, install bash where missing. Supported: Debian, Ubuntu and derivatives, Raspberry Pi OS (apt); Fedora, RHEL, CentOS, Rocky, Alma, Oracle (dnf/yum); Amazon Linux; SUSE (zypper); Arch (pacman); Alpine (apk).

| # | Title | What it does |
| --- | --- | --- |
| 1 | Clean up leftovers from an earlier run | Temporary files of earlier runs; running workloads and routes are kept |
| 2 | Install basic tools | curl, wget, git, jq, openssl, tar, gzip, unzip, `ss` and CA certificates, only what is missing; on Alpine the C++ runtime the musl runner needs |
| 3 | Check ports 80 and 443 | First Nearzero 0.1.x (spec 32.10): the uninstaller itself runs with `--list-0.1.x` and reads 0.1.x's parts by its own rules, changing nothing; when it finds any the run stops here (`failure.kind: "legacy_found"`, "This server still has Nearzero 0.1.x (nearzero-traefik, …)", with `failure.legacy`), unless it was started with Remove 0.1.x, which runs the uninstaller with `--remove-0.1.x --only-0.1.x` (0.1.x goes, nothing of 1.0) and goes on. Then the ports: free, or held by `nearzero-router`; otherwise stops naming the program or container |
| 4 | Install rclone | 1.71.2, checksum-verified (`pins.ts`) |
| 5 | Install Docker | From Docker's signed repository (apt, dnf) or the distribution's (Amazon, SUSE, Arch, Alpine), with the Compose and buildx plugins (pinned plugin binaries where packages lack them); Snap Docker is refused; an installed Docker is kept; started and enabled at boot (started directly without an init system) |
| 6 | Prepare the container runtime, the private network and the runner | Refuses rootless Docker; creates `nearzero-edge` unless a network of that name exists; sends the runner for the server's architecture and C library (checked against `SHA256SUMS` before sending and on the server), installs `/usr/local/bin/nearzero-runner`, writes `/etc/nearzero/runner.env` (0600) and a systemd unit or OpenRC service, and joins with a fresh one-time token (`nearzero-runner enroll`, the token in the environment only); the credential is `/var/lib/nearzero-runner/credential`, root-only |
| 7 | Add swap | Twice the RAM, 2 to 8 GB, only when there is none, the disk keeps 4 GB free, and the server isn't a container |
| 8 | Create Nearzero's folders | `/etc/nearzero/router` belongs to the SSH user (root on root servers), so the router runs as that user |
| 9 | Start the router | (Re)starts the runner, waits for it to connect (5 minutes) and report the router running with every check passing; the runner keeps the previous router until a new one runs |
| 10 | Open web ports in the firewall | 80/tcp, 443/tcp, 443/udp in ufw, firewalld or iptables when active; never a monitoring port; reminds about the cloud firewall |
| 11 | Install the builders | Railpack, Nixpacks and pack at the versions in `runner/tools/pins.ts`, checksum-verified, defaults linked from `<builders>/bin` |
| 12 | Set up monitoring | The runner collects metrics itself and listens on no port (D5), so nothing is opened |
| 13 | Add the SSH user to the Docker group | Skipped for root |
| 14 | Harden SSH | A block at the top of `sshd_config` (G3-02): key-only sign-in (`PasswordAuthentication no`, `KbdInteractiveAuthentication no` and `ChallengeResponseAuthentication no` where the OpenSSH knows them, `PubkeyAuthentication yes`, `AuthenticationMethods publickey`), root only with a key (a stricter `PermitRootLogin` is kept), `MaxAuthTries 3`, `LoginGraceTime 30`, `AllowAgentForwarding no`, `X11Forwarding no`, `AllowTcpForwarding local` (`no` before OpenSSH 7.4), `GatewayPorts no`, `PermitTunnel no`, `PermitUserEnvironment no`. Checked with `sshd -t`, then `sshd -T -C user=<setup user>,host=localhost,addr=127.0.0.1` must show passwords and keyboard sign-in off and `authenticationmethods publickey` for the setup user, or the step fails and the old file stays; only then it replaces the old file, reloaded through systemd, OpenRC or a HUP; then a new sign-in is tried, and the old configuration is put back if it fails |
| 15 | Configure monitoring | Waits for the runner's first metrics; non-fatal ("Monitoring setup skipped: …") |

Then "Setup Server: ✅" and the validation below; missing mandatory checks fail the run ("Server setup did not complete. Missing: …"). Success marks the server ready (setup is what marks a server set up over SSH ready; the runner connecting only marks servers that joined with the join command).

**Running setup again** keeps apps, databases, the router and its routes: an installed Docker is never reinstalled or restarted, the runner is restarted (containers keep running), the router is recreated only when its settings changed, and routes are sent again when the runner connects. Changing the SSH user and running setup again moves the router's folder to the new user.

## Runs

| Endpoint | Needs | Request | Response |
| --- | --- | --- | --- |
| `POST /servers/:id/setup` | Add and remove servers on that server | `{ sshUser? }` (the wrong-user button: changes the SSH user first, audited) | 202 `{ setup: SetupView, started }`; 409 "<server> is being deleted." while its delete runs (spec 32.29b), and "Security updates are already being installed on <server>." while Update now runs (spec 46.5) |
| `POST /servers/:id/setup/remove-legacy` | Add and remove servers on that server | | 202 `{ setup: SetupView, started }`; 409 unless the newest run stopped with `legacy_found` |
| `GET /servers/:id/setup` | Server access | | `{ setup: SetupView }` |
| `GET /servers/:id/setup/events?run=` | Server access | | Server-sent events, below |
| `GET /servers/:id/setup/log?run=` | Server access | | `{ runId, lines: { seq, text }[], text }` |

`host` answers 400 "The Nearzero host is set up by the installer, not over SSH."

- A run is a job (`servers.setup`, two attempts: a control plane that stopped mid-run starts it again from step 1).
- A run nothing was heard from for 10 minutes (no log line and no heartbeat) has **stopped reporting** (spec 32.23c): it ends as failed with `failure.kind: "stalled"` and the message "Setup stopped reporting.", its log says so, and its server reads Failed, so the banner goes and "Run setup again" comes back. The audit records it once, as `server.setup-finished` by Nearzero (a system actor) with `{ runId, result: "failed", kind: "stalled", message: "Setup stopped reporting." }` (spec 32.28d); the run's job, if it comes back later, records nothing more and doesn't change the run or the server. A run whose job is still waiting for its turn (another setup holds the setup lanes) isn't stalled: its 10 minutes start when its job starts (the job's `started_at`), and a job put back in the queue waits again. A check every minute ends them with nobody looking (spec 32.28d): the job `servers.setup-stale-sweep` on the schedule lane, which books the next check each time and which the schedule keeper starts again if its chain ends (`server-setup/stale-sweep.ts`). Every read of a server's setup state also ends such runs first (`server-setup/stale.ts` `endStaleRuns`): `GET /servers/:id/setup`, the events stream below while it follows one (it looks every 30 s), `GET /servers` and `GET /servers/:id` (and with them the Agent's reads of servers), the Agent's check before it creates or deploys on a server, starting setup, a runner update and the move from 0.1.x waiting for setup.
- Only one run per server goes at a time. A run is **stalled** when nothing happened for 5 minutes (no log line and no heartbeat; a working run beats every 30 s) or its job is gone. `POST` on a server with a run going answers it with `started: false` and `notice: "Setup is already running…"`; with a stalled one it ends that one (`failure.kind: "stalled"`) and starts another with `retriedStalled: true` and `notice: "Previous setup looks stalled. Retrying…"`. `GET` shows the same notices. A notice speaks of a run in progress, so it is `null` whenever the newest run isn't running, and a run the `POST` itself just started has none (spec 32.12).

```ts
interface SetupView {
  server: { id; name; target: "user@address:port"; setupState: "not_started" | "running" | "ready" | "failed"; setupStateLabel; hostKeyFingerprint };
  run: SetupRunView | null;   // the newest run
  notice: string | null;
  canManage: boolean;
  controlAddress: ControlAddressView;   // spec 32.14, above
}
interface SetupRunView {
  id; state: "running" | "succeeded" | "failed";
  step: number | null; stepTitle: string | null;          // running now, or where it stopped
  steps: { number; title; state: "waiting" | "running" | "done" | "skipped" | "failed"; note }[];
  stateLine;                                               // "Step 5 of 15: Install Docker"
  failure: { kind; message; hints: string[]; suggestedUser; fixCommand; presentedFingerprint;
             legacy: { names: string[]; lines: string[] } | null } | null;   // legacy_found: what goes
  retriedStalled; startedAt; lastActivityAt; finishedAt; logSeq;
}
```

**Events.** `run` `{ run }` (on open and at every change, including a new run starting: the stream then follows it from its first line), `log` `{ seq, text }` with id `<run id>:<seq>`, and `server` `{ server }` (the same view as `GET /servers/:id`: on open, after every `run`, and when the server's runner connects or goes away or a joined server is marked ready; sent only when it changed). `Last-Event-ID` (or `?lastEventId=`) resumes after that line. Keep-alive comments every 15 s. The console paints every place that shows the server from `server` (spec 32.1).

## Host keys

| Endpoint | Needs | Request | Response |
| --- | --- | --- | --- |
| `POST /servers/:id/host-key/trust` | Add and remove servers on that server | `{ fingerprint: "SHA256:…" }` | `{ hostKeyFingerprint }` |
| `DELETE /servers/:id/host-key` | same | | `{ hostKeyFingerprint: null }`: the next connection records the key again (after a rebuild) |

## Validation and the security audit (spec 9.4)

| Endpoint | Needs | Response |
| --- | --- | --- |
| `GET /servers/:id/validation` | Server access | `{ validation: ValidationView \| null }`: the newest, kept from setup or the last check. With `?fresh=1` (the details opening), a server that has been set up is checked now unless the stored result is under a minute old; one never checked over SSH (joined with the join command) waits for Check again |
| `POST /servers/:id/validation` | Server access | Signs in and checks now (read-only); two checks of one server at once share one sign-in |
| `GET /servers/:id/security-audit` | Server access | `{ audit: AuditView \| null }` |
| `POST /servers/:id/security-audit` | Server access | Signs in and reads now (read-only) |

Both checks only read the server, so anyone who can see it may run them; changing anything still needs the server's manage rights (spec 30, decisions part 2, R3-06). The Agent's `validate_server` and `security_audit` follow the same rule.

`ValidationView`: `{ checkedAt, checks: { id, label, mandatory, state: "ready" | "not_ready" | "version" | "unknown", value }[], ok, verdict }`. Mandatory: Docker (version, with Compose and buildx), Nearzero's folders, the builders (each pinned version), rclone, the container runtime (Docker Engine, not rootless), passwordless sudo and Docker group membership (non-root users), the private network, the router (running, as which user) and the runner (connected, its version). Optional: swap, monitoring. The private network and the router are read from `docker network inspect` and `docker container inspect`'s JSON (no template), with the last line Docker wrote to stderr: an empty answer, one that can't be read, or `[]` without Docker saying the object doesn't exist (Docker also answers `[]` when it can't reach its daemon) is `unknown`, which the console shows as "Couldn't check", with the value quoting Docker (`Docker said: "…"`); only Docker saying there is no such network or container makes them "Missing" or "Not running" (spec 32.23c). Verdicts: "All mandatory checks passed and the server is ready for deployments.", "Nearzero reports this server as X (Y). Finish setup before deploying." with X in the header badge's words (Setup needed, Failed), "Nearzero reports this server as Not reporting (its runner isn't connected)." (setup finished, so nothing to finish), "Mandatory checks still missing: …", "Nearzero could not confirm every mandatory server check." (also when the server can't be signed in to, with the reason).

`AuditView`: `{ checkedAt, items: { id: "firewall" | "ssh_password" | "ssh_keys" | "ssh_root" | "intrusion_ban", label, state: "good" | "attention" | "unknown", value, recommendation }[], error }`: ufw, firewalld or iptables, and whether it denies incoming traffic by default (ufw's default incoming policy, the firewalld default zone's target, an iptables DROP or REJECT policy or catch-all rule); an active firewall that lets in what no rule mentions needs attention. `sshd -T`'s password, keyboard-interactive, key, PAM and root settings. fail2ban, sshguard or CrowdSec running, installed or absent, whether it starts on boot (systemd or OpenRC), and for fail2ban whether an SSH jail is on: running without one, or not starting on boot, needs attention (R3-07).

Validation and the audit read the server over SSH (the break-glass path of D1) and ask the runner's link whether the runner is connected.

## Daily Docker cleanup (spec 9.4, 14.4, 15.3)

| Endpoint | Needs | Request | Response |
| --- | --- | --- | --- |
| `GET /servers/:id/docker-cleanup` | Server access (host: instance administrator) | | `{ cleanup: { running, enabled, defaultEnabled, description, timeZone, nextRunAt, last: { at, freedBytes, freedText, error } \| null } }` |
| `PUT /servers/:id/docker-cleanup` | Add and remove servers on that server (host: instance administrator) | `{ enabled }` | the same; audited `server.docker-cleanup-changed` |
| `POST /servers/:id/docker-cleanup/run` | Add and remove servers on that server (host: instance administrator) | `{ containers? }` (spec 36; no body works too) | 202, the same with `running: true`; audited `server.docker-cleanup-started` with `containers` (names) when it started one |
| `GET /servers/:id/docker-cleanup/containers` | The same | | `{ containers: [{ id, name, image, state, status, createdAt }], blocked: { reason: "move", message } \| null }` (spec 36) |

On by default for the host, off for other servers (`server.docker_cleanup`, also settable through `PATCH /servers/:id`). One scheduler job (`servers.docker-cleanup-tick`) ticks every 5 minutes on the grid, each tick booking the next with an idempotency key; a target whose 23:50 (in the time zone its runner reports) passed less than an hour ago gets one `servers.docker-cleanup` job per local day (key `docker-cleanup:<target>:<date>`), which sends the runner `system.prune { images: "unused", buildCache: true, keepLabel: "dev.nearzero.service" }`: Nearzero's own images stay, since the per-deploy rule and deleting their service prune them (versions kept for rollback, spec 33.2a, deploys.md). A runner that answers without echoing `keepLabel` (one from before 33.2a, which prunes them anyway), or refuses it (`invalid` or `unsupported`, then sent the plain prune), gives the notification a `note`: "Update the runner so cleanup keeps versions for rollback." A cleanup that ran writes the notification event `server.docker-cleanup` to `notification_outbox` with `{ server: { id, name }, freedBytes, freedText, localDate, ranAt, note? }` (dedupe key as above; the host's goes to the first workspace); the message's summary ends with the note. Failures are kept on `last.error` after three attempts.

`running` is true while a `servers.docker-cleanup` job for the target is queued or running. **Clean up now** (spec 32.41, the host's on Settings → About Nearzero) enqueues the same job with `{ target, manual: true }` in place of the date: the same prune, waiting while a deploy is going on the server and making deploys wait while it runs ("Queued: a Docker cleanup is running on <server>…"). One already queued or running is the one; a second call starts nothing (an advisory lock per target backs it). It records `last` (at, freed, error) but not the local date, so the day's 23:50 run stays due, and it writes no notification event.

**Stopped containers** (spec 36). `GET …/docker-cleanup/containers` lists, through the runner's `container.list`, the target's containers that are created, exited or dead and carry no `dev.nearzero.managed` label (Nearzero's own stopped containers stay: Start starts them again, a failed deploy's logs stay readable, a cancelled deploy starts the previous version again), oldest first. While a move from 0.1.x isn't finalized (`migration_state.phase` other than `finalized`), the list is empty with `blocked: { reason: "move", message }`, since going back to 0.1.x starts its stopped containers again. `POST …/run` with `{ containers: [ids] }` (at most 200) reads the list again and refuses with 400 "<name> isn't a stopped container Nearzero doesn't manage, so it stays. Open Clean up now again to see the list as it is now." when one isn't on it (or the move message while a move is open); with a cleanup already queued or running it answers 409 "A Docker cleanup is already running on <server>. Try again when it ends." instead of starting nothing. The job's payload carries the full ids (`{ target, manual: true, containers }`), and the run sends them with the prune (`system.prune … containers`), dropping them if a move opened meanwhile. `last` gains `removedContainers` (null when none were asked for, 0 when none went) and `containersNote`: which stayed and why ("1 stopped container stayed: old-web (it started again)."), that a move from 0.1.x kept them, or, from a runner that answers without `removedContainers`, "Stopped containers stayed: update this server's runner, then clean up again." The daily run never removes a container, and clears both.

## Automatic security updates (spec 46)

| Endpoint | Needs | Request | Response |
| --- | --- | --- | --- |
| `GET /servers/:id/security-updates` | Server access (host: instance administrator) | | `{ updates: SecurityUpdatesView }` |
| `PUT /servers/:id/security-updates` | Add and remove servers on that server (host: instance administrator) | `{ automatic }` | the same, with a check queued that writes the setting on the server; audited `server.security-updates-changed` with `automatic` |
| `POST /servers/:id/security-updates/check` | Server access (host: instance administrator) | | 202, the same with `checking: true`. 409 "Set up <server> first: its security updates are checked once it's ready." before setup. |
| `POST /servers/:id/security-updates/run` | Add and remove servers on that server (host: instance administrator) | | 202, the same with `installing: true`; audited `server.security-updates-started`. 409 before setup, while one runs ("Security updates are already being installed on <server>.") and during setup ("Setup is running on <server>. Try again when it ends."). |
| `POST /servers/:id/restart` | Add and remove servers on that server (host: instance administrator) | | 202, the same with `lastRestart.state: "restarting"`; audited `server.restart-started`, then `server.restart-finished`. 409 in the cases under **Restarting a server** below. |

```ts
interface SecurityUpdatesView {
  automatic: boolean;                 // on unless turned off for this server
  check: {
    at: string;                       // when it was checked
    system: string | null;            // "Ubuntu 24.04.1 LTS"
    family: "apt" | "dnf" | "other";
    unsupported: string | null;       // the line for systems Nearzero doesn't update
    automatic: boolean;               // what the server says
    managed?: boolean;                // Nearzero's own settings are there (absent: yes)
    waiting: number;
    waitingPackages: string[];        // up to 50
    other: number;
    restart: boolean;
    restartPackages: string[];        // up to 20
    lastInstalledAt: string | null;
  } | null;
  checkError: { at: string; message: string } | null;
  checking: boolean;
  installing: boolean;
  lastRun: { at: string; finishedAt: string | null; installed: number | null; error: string | null; output: string } | null;
  lastRestart: ServerRestartView | null;
}

interface ServerRestartView {           // also `lastRestart` on ServerView
  state: "restarting" | "done" | "failed";
  step: "stopping" | "waiting" | "checking" | null;
  at: string;
  finishedAt: string | null;
  services: number;                   // the reader's services that ran before it
  down: string[];                     // those of them that aren't back up now, by name
  error: string | null;               // follows "Couldn't restart <server>: "
  away: boolean;                      // it hasn't come back
}
```

The scripts run through the runner's `script.run` as root (`sudo -n` for a server set up as another user; the host too) and print `::nz::` lines that `parseSecurityOutput` reads (`apps/control/src/server-setup/security-updates.ts`). Debian and Ubuntu get `/etc/apt/apt.conf.d/zz-nearzero-security-updates` (daily installs or `"0"`, never a restart, the Docker packages blacklisted) and, where needrestart is installed, `/etc/needrestart/conf.d/52nearzero.conf`; dnf systems get `/usr/local/lib/nearzero/security-updates` with the `nearzero-security-updates` service and timer. Setup's step 16 runs the same script over SSH and never fails setup. `installer/uninstall.sh` and server removal take all of it away.

Jobs, in the cleanup lanes: `servers.security-updates-tick` every hour (one chain) queues `servers.security-updates-check` for each ready server whose last check is a day old (6 hours after a failure), key `security-check:<target>:<hour>`; Check now, the switch, the Security tab's stale look and every run queue one too. `servers.security-updates-run` waits for a setup run to end, then up to 5 minutes for the package lock and stops after 30. The newest check, the last run and the choice live in `security_updates` (one row per target). A check that first finds a restart needed writes the notification event `server.restart-needed` with `{ server: { id, name }, packages, foundAt }`, once until a check finds none. Server cards read `{ restart, waiting }` from the server list (`securityUpdates`), shown as **Restart to finish updates** ("Restart needed" for people who may not restart it) or "N security updates waiting" (when automatic installs are off, or one waited more than 2 days).

**Restarting a server** (spec 46.7; `apps/control/src/server-setup/server-restart.ts`). `POST …/restart` answers 409 with the reason before setup, while a deploy, a task, a backup, a Docker cleanup, setup, a runner update or security updates run there, while it restarts already, and when its runner isn't connected. One job, `servers.restart`, then does it in short steps, each saved in `server_restart`, so Nearzero can stop at any point and go on without restarting the server twice:

1. It holds new work for the server, notes which containers of Nearzero's services run, and checks that Docker and the runner start with the server (setting them to if they don't). A server without systemd or OpenRC is refused: nothing would start its apps again.
2. It asks the server to restart and waits up to 15 minutes for the runner to connect from another boot. The same boot after 5 minutes means it didn't restart.
3. Containers that come back by themselves get 20 seconds. What still isn't up is started, databases first and a Compose stack in its own order, up to 3 times each, for up to 5 minutes. A health check that passed before has to pass again.

Deploys asked for meanwhile wait ("Queued: <server> is restarting. This deploy starts when it is back."), task runs and backups stay queued too, and setup, Update now and deleting the server answer 409. A server that comes back after the 15 minutes has its services checked then. `down` and `services` cover only what the reader may see, and a service stopped or deleted since is left out.

## Deleting a server (spec 9.6)

Every delete is a removal the person follows, carried out by one job (`servers.remove`), and deleting a server removes Nearzero from it (spec 32.28e):

- `DELETE /servers/:id`: 202 `{ deleted: false, removal, message }` ("Removing Nearzero from the server, then deleting it.").
- With services and without `?deleteServices=true`: 409 "Server has active services, please delete them first" (or, when one of them wasn't given to the person, that the server has services they weren't given, naming none).
- While setup runs there: 409 "<server> is being set up. Wait for setup to finish, then delete it." While its runner is being updated: 409 "<server>'s runner is being updated. Wait for it to finish, then delete it." (spec 32.29b; a run or an update that stopped reporting ends first and keeps nothing out, and an update that only waits its turn doesn't either). With the server's row locked as setup and an update lock it to start, so neither starts beside a delete.
- While the delete runs, nothing new lands on the server (spec 32.29b): creating a service on it (a new environment leaves its copy out, saying so), a deploy of a service on it, setup starting and a runner update (asked for or queued on connect) answer 409 "<server> is being deleted.". Each takes the server's row as the delete does to start (service creation and deploys `FOR KEY SHARE`, before anything else the delete locks), so one starting meanwhile waits for the other. An update queued before the delete waits for it ("work"), and goes with the server. A service never moves to another server in this version, so there is no move to refuse.
- With `?deleteServices=true` (the dialog's checkbox): the same 202 ("Deleting the server's services, then the server."). Each project's services on the server become one delete run (the same runs, items and teardown as a project delete); the person needs delete rights on every one of them. When one couldn't be removed, the server is kept with each service's reason, and nothing below happens.
- Then Nearzero removes itself from the server, the way the host's uninstaller removes it from a connected server (32.10, 32.23b): its containers, volumes, networks and images, the build cache its builds made, the firewall rules and Docker CLI plugins setup recorded adding, setup's SSH configuration backup, Nearzero's Docker daemon log, and its runner, folders and files. Docker, the docker group and anything of the person's stay.
  - Its runner does it (`server.uninstall` with the apps Nearzero ran there, docs/runner-protocol.md), after the control plane checked through `container.list` that no container carrying `dev.nearzero.component=control` runs on that Docker.
  - When the runner can't (offline, too old to know `server.uninstall`, or it failed), Nearzero signs in over SSH with the server's stored key, and only when setup recorded its host key (one seen for the first time is never accepted here), and runs the uninstaller of its own version (`installer/uninstall.sh --yes --server-delete --apps=… --setup-plugins=…`). That mode removes nothing on the Nearzero host's machine, never removes Nearzero 0.1.x, and writes `nzu-delete…` lines with what it removed and kept, or why it removed nothing (Docker stopped, 0.1.x on the server, a move from 0.1.x not finalized).
  - When neither works, the server is deleted all the same, and the result says "Couldn't reach <server> to remove Nearzero from it. To remove it later, run this on the server: curl -fsSL https://cdn.nearzero.dev/uninstall.sh | sudo bash". When the uninstaller there refused, the result gives its reason and the same command. The records go in both cases: a failed attempt isn't kept for a retry, since the command removes the rest.
  - A server that turns out to be the Nearzero host's machine keeps everything: "<server> is also the Nearzero host, so nothing was removed from it."
  - A server set up before 1.1.0-dev kept no record of what setup added (1.1.0-dev and every later version record it, spec 32.29b): the Docker CLI plugins its setup log shows Nearzero installed ("Installed the compose|buildx plugin …") are removed by name, and the firewall rules for 80 and 443 stay, with the commands that close them in the firewall its log names ("Opened 80/tcp, 443/tcp and 443/udp in ufw|firewalld|iptables").
  - A server setup never signed in to, whose runner never joined, had nothing of Nearzero's, and nothing is tried.
  - What it did is written once (`server_removal.uninstall`, migration 0991) before the records go, so a job that runs again doesn't do it twice. The runner is revoked, the server's records go, and `server.deleted` is audited with `{ name, withServices, nearzero, via }`.
  - Its services' teardown stopped by the control plane stopping is no answer either: each such service stays "removing", nothing is recorded, the server is kept as it is, and the job runs again after the restart (spec 32.29b).
  - When the control plane stops before the runner or the uninstaller answered (its runner hub stopping, or the job told to stop), nothing is written, the records stay, and the removal stays running: the job runs again after the restart (spec 32.29b), so it isn't recorded as "Couldn't reach". After a restart, a runner that was connected when Nearzero stopped (last heard from in the 2 minutes before the control plane started, and not since) is given until a minute after the start to reconnect before SSH is tried; a runner that went away while the control plane ran isn't waited for.
- `GET /servers/:id/removal` → `{ removal: { id, state, server, message, uninstall, items: { serviceId, name, projectName, environmentName, state, reason }[], counts, createdAt, finishedAt } | null }`, also after the server is gone. `message` is "Server deleted" when it ends, followed by the sentence above when there is one. `uninstall` is null until Nearzero removed itself, then `{ outcome: "removed" | "nothing" | "host" | "unreachable" | "refused", via: "runner" | "ssh" | null, note, removed: string[], kept: string[], commands: { what, command }[] }`: each kept line says why it stayed, and `commands` remove what stayed. The console's delete dialog says first "Nearzero removes itself from this server: its router, its files, and the firewall rules and Docker plugins setup added. Docker and anything of yours stay." and shows this result until it is closed.
- The Agent's `remove_server` starts the same removal (refusing a server with any service, as before).
- A `servers.uninstall-runner` job queued by an earlier version's delete still runs: it signs in when it can and removes the runner's service and credential.

## Updating a server's runner after an upgrade (spec 32.25)

Upgrading Nearzero replaces only the host's runner (the installer). A server's runner older than this Nearzero (semantic versions, pre-releases first: 1.0.0-dev < 1.1.0-dev < 1.1.0) is updated to the runner Nearzero carries, over SSH as setup installs it; the same or a newer runner is left alone, and nothing is ever moved to an older one. Only remote servers that setup set up (at least one succeeded run) are updated, and never while setup runs there; `POST /servers/:id/setup` answers 409 "The runner on this server is being updated. Run setup again once the update has finished." while an update runs.

- **When.** Each time an older runner connects (every runner reconnects after an upgrade, and a server that was off does once it is back; a runner refused for its protocol counts too), on **Update runner**, and once a day (`servers.runner-update-sweep`, booked by the schedule keeper) for a server whose last update failed. A runner connecting or the daily retry doesn't try again within 5 minutes of a failure. Each update is a row of `runner_update` (migration 0988) and a `servers.runner-update` job in the setup lanes.
- **Only while nothing runs.** The update waits (the job is deferred, nothing is stopped) while a build or deploy, a task run, a backup or restore, or the daily Docker cleanup runs on the server, or while the runner carries out other work for Nearzero, and while another server of the workspace is being updated: one at a time per workspace (a unique index backs it). From the moment it starts until the new runner is connected, deploys of the server stay queued ("Queued: the runner on <server> is being updated to <version>. This deploy starts once that has finished.") and other work sent to the server waits in the runner hub (up to 5 minutes), then runs on the new runner instead of failing. Reads, logs and terminals don't wait. An update that stopped reporting (nothing heard for 15 minutes and its job gone, for example after its job used its 3 attempts mid-update) holds nothing: a deploy about to start, setup starting and the next server's update end it first, as failed ("The update stopped reporting, so Nearzero stopped waiting for it"), without waiting for the daily retry. A runner that connects as the version an update was going to, or newer, ends that update as done.
- **How.** It signs in with the server's recorded key, user and host key (a host key that doesn't match the recorded one is never accepted). With no recorded host key (after **Forget host key**, or once the address or port was changed) it doesn't connect at all, automatically or on Update runner, and fails: "This server's host key isn't recorded, so Nearzero didn't connect to it. Run setup again from the server's page: setup records the host key". Only setup, which someone starts, records a key on first contact. It checks passwordless sudo, reads the facts, and sends the binary for the server's platform, chosen as setup chooses it. On the server (`update-scripts.ts`): the upload is checked against Nearzero's SHA-256 and put beside the old runner as `nearzero-runner.new`, which must answer `version`; then the old binary is kept as `/usr/local/bin/nearzero-runner.previous`, the new one takes its place, and the runner is restarted with the server's service manager (`systemctl restart`, `rc-service … restart`, or, with no init system, the pid file and the runner's command line: SIGTERM, up to 25 seconds, then a new `setsid nohup` start). Nothing else of setup runs: Docker, the router, the runner's settings and credential, the firewall and SSH are untouched, and the runner leaves the router container as it is unless its settings change.
- **Rollback.** If the new runner hasn't connected with the new version within 2 minutes, `.previous` is put back and restarted, and the update fails: "The new runner didn't connect within 2 minutes, so the old one was put back and restarted". If it couldn't be put back, the reason says so and why, for example "The new runner didn't connect within 2 minutes, and the old runner couldn't be put back. The server has no copy of the old runner. Run setup again from the server's page to install the runner" (or "Signing in again failed: <setup's message>" in place of the middle sentence); the same holds when replacing the binary itself failed.
- **Removal.** Deleting the server, the runner's `server.uninstall` and `uninstall.sh` run on the server remove `nearzero-runner.previous`, and a `nearzero-runner.new` an update left half-way, with the runner; the uninstaller also counts either one as Nearzero still being there.
- **What people see.** `runner.update` and `runner.canUpdate` on every server view (docs/api/servers.md). While it runs, the card and the Overview say "Updating the runner to 1.1.0-dev"; the Overview also says when one waits its turn. A failed update leaves the old runner working, and both say "This server's runner is 1.0.0-dev and Nearzero is 1.1.0-dev. Updating it failed: <reason>." with setup's own messages as the reason (passwordless sudo missing, the key refused, the server unreachable, a changed host key), for as long as the runner is older and Nearzero still carries that version. **Update runner** (the card's menu, and the Overview's Setup and runner group) shows only to people who may set the server up, only while the runner is older and no update runs.
- **Audit.** Every update, finished or failed, is recorded as `server.runner-update-finished` by the system actor "Nearzero", with the server's name and both versions.
- **The Agent** reports each server's runner version and any update that waits, runs or failed (`list_servers`, `read_server`); it can't start one.

`POST /servers/:id/runner/update` (Update runner; **Add and remove servers**, `server.manage`) → 202 `{ runner }` with the update queued; 409 with the reason when there is nothing to do ("This server's runner is already up to date.", "The runner on this server is already being updated.", "Set this server up first: its runner is updated once setup has finished.", "Setup is running on this server; it installs this Nearzero's runner.", "<server> is being deleted."); 400 for `host` ("The Nearzero host's runner is updated by the installer, not over SSH.").

## Settings

| Setting | Meaning |
| --- | --- |
| `NEARZERO_SSH_STRICT_HOST_KEY_CHECKING` | true: refuse servers whose host key wasn't recorded or trusted (default false) |
| `NEARZERO_RUNNER_BINARIES_DIR` | The compiled runners and their `SHA256SUMS` (`runner/scripts/build.ts`), as plain files or gzip-compressed (`<file>.gz`; `SHA256SUMS` lists the binaries themselves). Default: `$NEARZERO_APP_DIR/runner-binaries` when it exists (the image compiles all four there, compressed), else `runner/dist` of the checkout |

Setup writes the runner's settings from the install: the encrypted address servers reach (an `https://` `NEARZERO_RUNNER_CONTROL_URL`, the console's hostname once its certificate is valid, or Nearzero's own TLS port on its public IP with `NEARZERO_CONTROL_FINGERPRINT=sha256:<hex>`; never a plain `http://` one, and setup stops with `no_control_address` when there is none; docs/runner-protocol.md), `NEARZERO_ACME_EMAIL`, the install's router image and builder pins (G4-18), and `NEARZERO_RUNNER_CONTAINERIZED=false` (which now wins over guessing from `/.dockerenv`).

## Audit events

`server.setup-started` (`removeLegacy: true` for Remove 0.1.x), `server.setup-finished` (`result: ready | failed`, `kind`), `server.updated` (the wrong-user button), `server.host-key-trusted`, `server.host-key-forgotten`, `server.docker-cleanup-changed`, `server.docker-cleanup-started` (Clean up now), `server.delete-started`, `server.deleted`, `server.runner-update-requested` (Update runner, by the person: `from`, `to`), `server.runner-update-finished` (by the system actor "Nearzero": `server`, `from`, `to`, `result: updated | failed`, `kind` and `reason` when it failed, `trigger: connected | daily | manual`).

## Console

The Servers page mounts `ServerDialog` in `[data-server-setup-mount]` and asks for it with `nz:server-setup` (Create and Run setup again: it opens on Setup and starts setup, or rejoins the run going) and `nz:server-details` (View) (`client/servers.ts`, `client/server-dialog.ts`). One dialog with a header (the name, `user@address`, one status badge: Ready, Setting up, Setup needed, Failed, Not reporting) and tabs that switch in place (the WAI-ARIA tabs pattern; a server that needs setup opens on Setup, any other on Overview, and the chosen tab stays while it is open):
- **Overview**: Connection (address, port, user, SSH key, host key fingerprint with Copy, Forget host key), Setup and runner (setup finished, runner, runner version; the runner's update and **Update runner**, spec 32.25), Description, App addresses (the plain line of docs/api/domains.md), Maintenance (the daily cleanup switch, and **Clean up now** for who may add and remove servers there once the server is Ready: it asks inline, listing what goes, the stopped containers Nearzero doesn't manage by name with a ticked box, and what stays; spec 36).
- **Monitoring**: CPU, memory and disk over time, and the alerts (spec 14.2).
- **Checks**: the validation verdict and grid, Check again.
- **Security**: where the security updates stand, each line with its button (**Update now** and **Restart** ask first, in a dialog over this one), the automatic installs' switch, then the security audit with Run audit.
- **DNS**: the server's hostname record in plain words, with the provider's steps folded, or how to get a domain.
- **Setup**: the notice (shown only while a run on the server is running: when the run's state arrives from the event stream as stopped, failed or finished, it goes at once, with no reload; spec 32.12), the state line, the failure with its next step (**Use <user> and run setup again**, **Trust this host key and run setup again**, **Forget host key and run setup again**, the fix command with Copy, and for Nearzero 0.1.x **Remove 0.1.x from this server**, which lists what goes and asks first: **Remove 0.1.x and continue setup** or Cancel), the fifteen steps, "Setup logs" (marked Live while a run goes) with Copy, and **Run setup** / **Run setup again**. On success of a run the dialog followed: the toast "Server setup completed"; with the DNS record still missing it stays open with "Server setup completed. Add one DNS record so apps here get their own address." and **Show DNS record**, otherwise it closes. A followed run that fails: the toast "Setup failed" (G3-08).

The dialog follows `GET /servers/:id/setup/events` while it is open and publishes each `server` event to `client/server-state.ts`, which repaints every card of that server (status, phone line, error, the menu's Run setup again) and drops prefetched pages; a card still setting up with no dialog following it is read again every 5 seconds for as long as it takes (spec 32.23c), and once its run started 10 minutes ago or more its setup view is read too, every 30 seconds, which ends a run that stopped reporting (each 5-second read of the server ends one too; a run whose job is still waiting for its turn isn't one, spec 32.28d). A setup started from the dialog is read at once when the start is answered, so its card says Setting up and turns Ready even when the dialog was closed before the run began. The DNS tab never goes blank: when `GET /servers/:id/dns-card` fails it says "Couldn't look up the server's DNS record: <message>" with Try again. At phone width the dialog is a full-height sheet.

## Tests

- `apps/control/test/server-setup-rules.test.ts`: messages, parsing (wrong user, sudo, facts, ports, audit), swap, verdicts, the cleanup time, redaction, and the script rules for every family, init system and user.
- `apps/control/test/server-setup.test.ts`: runs against a scripted SSH server (wrong user and the button, sudo, key rejected, unreachable, unsupported, host keys and strict mode, a failed step's sentence, already running and stalled, the notice only while a run runs, permissions, the cleanup switch, deleting with services, Nearzero 0.1.x stopping step 3 and Remove 0.1.x, the reach check first with each kind's message, a loopback tunnel and the link-port fallback, and who may read where servers reach Nearzero).
- `apps/console/e2e/legacy-removal.e2e.ts`: the Remove 0.1.x panel in Light, Dark and Dusk at 375 px.
- `apps/console/e2e/server-setup-dialog.e2e.ts`: the Setup tab in Light, Dark and Dusk at 375 and 1440 px: "Setup is already running…" while a run waits on a silent SSH port, gone with no reload the moment it fails (spec 32.12); "Servers reach Nearzero at <address>" with the private-address warning in Add server and on the Setup tab (spec 32.14).
- `apps/control/test/server-reach.test.ts`: the reach script under a real `sh` against a listener and a closed port, reading its answers, and the address view; `packages/shared/test/address-kind.test.ts`: address kinds (IPv4 and IPv6) and the messages (spec 32.14).
- `apps/console/test/servers.test.ts`: the banner's rule for each run state and the transitions (spec 32.12).
- `e2e/server-setup/setup.e2e.ts` (`bun run --cwd e2e test:server-setup`, behind the DinD lock): Ubuntu 24.04 with systemd refusing root, a user without passwordless sudo, and Alpine without bash or an init system, as privileged containers with Docker inside.
- Runner updates (spec 32.25): `packages/shared/test/runner-update-rules.test.ts` (semantic version order, only strictly older runners, the words); `apps/control/test/runner-update-scripts.test.ts` (the stage, switch and rollback scripts for systemd, OpenRC and no init under bash with fake tools); `apps/control/test/runner-update.test.ts` (when an update starts, waiting for work and for another server, one at a time per workspace, work held in the hub, deploys waiting, setup refused, the update over a scripted SSH server, rollback, an old runner that couldn't be put back (no copy of it, or signing in again refused), a changed host key, no recorded host key after Forget host key or a new address, missing sudo, an update that stopped reporting no longer holding a deploy, setup or another server's update, a runner connecting as the new version ending its update, Update runner, the audit and the Agent); `apps/console/test/runner-update.test.ts` (the card and the Overview); and case (d) of `e2e/server-setup/setup.e2e.ts`, with this source built as an older runner (0.9.0-e2e) for the test only (`e2e/server-setup/versioned-runner.ts`): on Ubuntu with systemd and on Alpine with no init, the runner is updated after it reconnects to the "upgraded" Nearzero while a request loop sees no failure, the router and the app keep their containers, setup's files and runs are unchanged and a deploy asked for meanwhile runs afterwards; a refused SSH key fails with Update runner and the old runner keeps working; a deploy in progress is waited for; a server whose runner was off is updated once it is back; and a new runner that never connects is replaced by the old one after 2 minutes. Case (e), "owner rehearsal", replays the owner's server: set up on Docker 29 with the containerd image store and running the real 1.0.0-dev runner, built from the repository's `v1.0.0-dev` tag as that tag's Dockerfile builds it (`e2e/server-setup/tag-runner.ts`, in a temporary `git worktree`, nothing downloaded; cached in `NZ1_E2E_TAG_RUNNERS`), a Railpack deploy of a small Hono app fails with "The build didn't leave an image named nearzero/…"; once Nearzero carries this source's runner (the newer `VERSION`) instead of the tag's, the runner updates itself when it reconnects and the same app deploys and serves. Alone: `bun run --cwd e2e test:server-setup -t "owner rehearsal"`.
