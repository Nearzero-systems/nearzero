<div align="center">
  <a href="https://nearzero.dev">
    <img src=".github/assets/banner.png" alt="Nearzero: run production like you have an ops team" width="100%" />
  </a>
  <br />
  <br />
  <a href="https://nearzero.dev">Website</a> ·
  <a href="https://nearzero.dev/docs">Docs</a> ·
  <a href="https://nearzero.dev/changelog">Changelog</a> ·
  <a href="https://github.com/Nearzero-systems/nearzero/releases">Releases</a>
</div>

<br />

Nearzero is a free, open source, self hosted PaaS with an AI agent. It turns servers you own into a platform that looks after itself: it ships every push, renews your certificates, backs up your databases and cleans up the disk. When something still breaks at 3 a.m., ask its Agent: it reads the logs, works on your servers and fixes what it can. Every command that changes a server waits for your click.

One person, covered like a whole team.

## Get started

Run one command on a Linux server you own (amd64 or arm64):

```bash
curl -fsSL https://cdn.nearzero.dev/install.sh | sudo bash
```

The installer asks every question first: your admin account, then a domain for HTTPS when the server has a public IPv4 address. It installs Docker if it's missing, starts Nearzero and prints the address to open. On Alpine, install `bash`, `curl` and `sudo` first.

Then connect GitHub, GitLab, Bitbucket or Gitea, and add the servers your apps will run on. Nearzero only needs an IP address and SSH access, as root or any user with passwordless sudo. The machine you installed Nearzero on runs Nearzero itself, so your apps go on the servers you add.

To upgrade, run the same command again. Your settings and data stay, and each server's runner updates itself.

<details>
<summary>Install a pinned version and check it first</summary>

Pick any version from [Releases](https://github.com/Nearzero-systems/nearzero/releases):

```bash
VERSION=1.4.10
curl -fsSLO "https://cdn.nearzero.dev/v$VERSION/install.sh"
curl -fsSLO "https://cdn.nearzero.dev/v$VERSION/install.sh.sha256"
sha256sum -c install.sh.sha256 && sudo bash install.sh
```

To remove Nearzero, back up with `sudo nearzero backup-db`, then run `curl -fsSL https://cdn.nearzero.dev/uninstall.sh | sudo bash`. [`installer/README.md`](installer/README.md) lists every install setting and what Nearzero creates on a server.

</details>

## The Agent

**Hand it the chores. Keep the say.** Ask in plain words. The Agent reads your setup, does the work on your servers and stays inside the policies you set.

- **Ships a repo in one message.** "Deploy acme/web on prod1": it reads the code, picks the build, deploys it and puts it on HTTPS. Every push after that deploys on its own.
- **Fixes failed deploys.** It reads the build log, fixes what it can (the builder, the source folder, the port, a variable), deploys again and follows it. When the fix is yours to make, it says exactly what to change.
- **Works on your servers.** It runs commands over SSH, reads what they print and decides what to look at next. Commands that only look, like disk space, containers and logs, run at once. A command that changes the server shows you the exact command and why, and nothing runs until you click Run command. Risky ones get a red warning, and a few that would cut Nearzero off the server are refused outright.
- **Checks from outside.** DNS, websites, certificates and ports, the way your visitors see them.
- **Never sees your secrets.** Variable values, passwords and tokens are hidden from the model, including in everything a server sends back.
- **Stays inside your rules.** Workspace policies decide what it may do. Production is off until an owner or admin turns it on by typing a confirmation, and every command it runs on a server is recorded.

It uses your workspace's own OpenRouter key, with Sonnet 4.5 as the default model. Everything the Agent does, you can see and do yourself in the dashboard, and the dashboard works without it.

## Underneath, the parts that keep running

| Area | What you get |
| :--- | :--- |
| **Every push, deployed** | Push to GitHub, GitLab, Bitbucket or Gitea, or deploy a Docker image or an uploaded archive. Nearzero works out how to build your app (Railpack, Nixpacks, Heroku or Paketo buildpacks) or uses your Dockerfile. A broken build never replaces what's running. |
| **Rollbacks** | Go back to an earlier version in one click. When its image is still on the server, nothing is rebuilt. |
| **Compose stacks** | Run Docker Compose stacks next to your apps, with domains and logs for each service. |
| **Databases** | PostgreSQL, MySQL, MariaDB, MongoDB, Redis and libSQL, each with a connection URL ready to copy. |
| **Backups you can restore** | Databases and volumes back up to your own S3-compatible bucket on a schedule. Old copies are cleared out, and you restore from the dashboard. |
| **HTTPS that renews itself** | Let's Encrypt certificates for every domain. Nearzero checks your DNS before it asks, so a missing record never burns through your limits. |
| **Servers** | Nearzero installs Docker, Traefik and its runner on each server you add. Requests to a server's bare IP address are refused, and Clean up now frees the disk when you need it. |
| **Logs and analytics** | Build logs, live app logs, request logs and analytics with countries, and a terminal in any container. |
| **Alerts where you already are** | Deploys, failed builds, backups, cleanups and server alerts can post to Slack, Discord, Telegram, email, Microsoft Teams, Mattermost, Lark, Gotify, ntfy, Pushover, Resend or your own webhook. |
| **Scheduled jobs** | Run scripts on a schedule inside a container or on a server, with a log of every run. |
| **Your team** | Invite people, give each one only the projects and servers they need, and turn on two-factor sign-in. |
| **Settings per environment** | Separate values for production and staging, plus shared ones every service in an environment gets. |

## Open source, and yours to keep

- **AGPL 3.0.** Use it, change it and run it anywhere, for free. No trial, no seats, no lock-in. If you offer a changed version to other people, over a network too, you share your changes under the same license.
- **Nothing is metered.** Your bill is the servers you picked, and teammates are free.
- **Plain Docker underneath.** Your apps are ordinary containers, so you can leave whenever you like.
- **No telemetry.** Nearzero collects no usage data.

## Documentation

| Where | What it covers |
| --- | --- |
| [nearzero.dev/docs](https://nearzero.dev/docs) | Guides and reference for using Nearzero |
| [`spec/00-index.md`](spec/00-index.md) | The product specification: what Nearzero does, with its rules, limits, error cases and acceptance criteria |
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | How the console, the control plane, the runner and the database fit together |
| [`docs/api/`](docs/api/) | The control plane's HTTP API, area by area, and the runner protocol in [`docs/runner-protocol.md`](docs/runner-protocol.md) |
| [`installer/README.md`](installer/README.md) | The installer, its settings, the `nearzero` server command and the release files |

## Contributing

Read [`CONTRIBUTING.md`](CONTRIBUTING.md) before your first change. Every commit is signed off under the Developer Certificate of Origin (`git commit --signoff`). To report a vulnerability, follow [`SECURITY.md`](SECURITY.md) instead of opening an issue.

You need [Bun](https://bun.com) (the version in `package.json` under `packageManager`) and Docker.

```bash
bun install
docker compose -f docker-compose.dev.yml up -d   # PostgreSQL on 127.0.0.1:55440
bun run dev                                      # control plane on :4100, console on :4400
```

| Command | What it does |
| --- | --- |
| `bun run lint` | Biome lint and format check |
| `bun run format` | Applies Biome's formatting and safe fixes |
| `bun run typecheck` | TypeScript in every workspace, `astro check` for the console |
| `bun test` | Unit tests; the database tests create and drop their own databases on the development PostgreSQL |
| `bun run test:e2e` | Builds the control plane and console, starts them in production mode and checks them over HTTP |
| `bun run build` | Builds the console, the control plane and the runner binaries |

| Folder | What lives there |
| --- | --- |
| `apps/control` | The control plane (Hono on Bun): HTTP API, database migrations, background jobs and the Agent |
| `apps/console` | The web console (Astro) |
| `runner` | The runner every server runs, compiled to one binary per architecture |
| `packages/shared` | The product version and the schemas and rules the other parts share |
| `installer` | `install.sh`, `uninstall.sh` and the `nearzero` server command |
| `container` | The image's supervisor, health check and `nearzero-control` command |
| `e2e` | End-to-end suites |

## License

Copyright 2026 Nearzero Systems. Licensed under the GNU Affero General Public License v3.0 (AGPL-3.0-only); see [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE). Releases up to and including 1.4.4 were published under the Apache License 2.0 and stay under it.
