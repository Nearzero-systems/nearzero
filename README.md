<p align="center">
  <a href="https://nearzero.dev">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/assets/logo-dark.png" />
      <source media="(prefers-color-scheme: light)" srcset=".github/assets/logo-light.png" />
      <img src=".github/assets/logo-light.png" height="56" alt="Nearzero" />
    </picture>
  </a>
</p>

<p align="center">The open source Vercel alternative, on servers you own</p>

<p align="center">
  <a href="https://nearzero.dev">Website</a> |
  <a href="https://nearzero.dev/demo">Live demo</a> |
  <a href="https://nearzero.dev/docs">Documentation</a> |
  <a href="https://discord.gg/CmnygJepAn">Discord</a> |
  <a href="https://nearzero.dev/changelog">Changelog</a> |
  <a href="LICENSE">License (AGPL 3.0)</a> |
  <a href="CONTRIBUTING.md">Contribute</a>
</p>

[Nearzero](https://nearzero.dev) is the open source alternative to Vercel and Heroku that runs on servers you own. One command installs it. After that it deploys your apps from Git, runs your databases, backs them up and renews HTTPS, and its Agent does the server work when you ask in plain words.

<p align="center">
  <a href="https://nearzero.dev/demo">
    <img src=".github/assets/screens/agent.png" width="1440" alt="The Nearzero dashboard: the Agent explains why a deploy failed and deploys it again" />
  </a>
</p>

<hr>

## Getting started

| Option | Description |
| --- | --- |
| **[Install on your server](https://nearzero.dev/docs/self-hosting)** | One command on a Linux server you own. Free, with every feature |
| **[Live demo](https://nearzero.dev/demo)** | Look around a workspace with sample data. Nothing to install |
| **[Enterprise](https://nearzero.dev/enterprise)** | Our team installs Nearzero on your servers and runs it for you |

Run this on a Linux server you own (amd64 or arm64):

```bash
curl -fsSL https://cdn.nearzero.dev/install.sh | sudo bash
```

The installer asks for your admin email and a password, then a domain for HTTPS when the server has a public IPv4 address. It installs Docker if it's missing, starts Nearzero and prints the address of your dashboard. On Alpine, install `bash`, `curl` and `sudo` first.

Then connect GitHub, GitLab, Bitbucket or Gitea, and add the servers your apps will run on. Nearzero needs an IP address and SSH access, as root or any user with passwordless sudo. The server you installed Nearzero on runs Nearzero itself, so your apps go on the servers you add.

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

<hr>

## Key features

- Deploys on every push from GitHub, GitLab, Bitbucket and Gitea, or from a container image or an uploaded archive
- Builds Node.js, Bun, Python, Go, PHP, Ruby, Java, Rust, .NET, Elixir, Deno and static sites without a Dockerfile, or uses yours
- One click rollbacks, and a failed build never replaces the version that's running
- Postgres, MySQL, MariaDB, MongoDB, Redis and libSQL next to your apps
- Scheduled database and volume backups to any S3 compatible storage, with restores from the dashboard
- Docker Compose stacks, with domains and logs for each service
- Your own domains, with Let's Encrypt certificates that renew themselves
- Any number of servers over SSH, with CPU and memory charts and alerts
- A preview address for each open pull request, once you turn previews on
- Build logs, live app logs, a terminal in the browser and request analytics
- Scheduled tasks, with a log of every run
- Alerts to Slack, Discord, Telegram, Microsoft Teams, email, your own webhook and six more
- A public status page for the services you pick
- Roles and access policies, single sign on (OpenID Connect and SAML), SCIM and two factor sign in
- An audit log you can search and export, with copies sent to your own S3 bucket or SIEM
- An Agent that sets up servers, deploys repositories and fixes failed builds, inside the policies you set
- No telemetry. Nearzero collects no usage data

<hr>

## Comparison

| Feature | Nearzero | Vercel, Heroku, Railway | Coolify, Dokploy | A bare server |
| --- | --- | --- | --- | --- |
| **Runs on servers you own** | ✅ | ❌ | ✅ | ✅ |
| **No bill per user, per build or per hour** | ✅ | ❌ | ✅ | ✅ |
| **HTTPS, backups and alerts built in** | ✅ | ✅ | ✅ | ❌ |
| **An AI agent that works on your servers** | ✅ | ⚠️ For their own platform | ⚠️ MCP, or help with files and logs | ❌ |
| **Rules for what that agent may do** | ✅ | ⚠️ Approval for some changes | ⚠️ Token scopes or roles | ❌ |
| **Free and open source** | ✅ | ❌ | ✅ | ✅ |
| **Easy to leave: plain Docker underneath** | ✅ | ⚠️ Platform specific setup | ✅ | ✅ |
| **One click app catalog** | ❌ | ⚠️ Templates or add-ons | ✅ | ❌ |
| **Global CDN** | ❌ | ✅ | ❌ | ❌ |

The [full comparisons](https://nearzero.dev/compare) cover each one, including where it is ahead.

<hr>

## The Agent

Ask in plain words. The Agent reads your setup, does the work on your servers and stays inside the policies you set.

- **Ships a repository in one message.** "Deploy acme/web on prod1": it reads the code, picks the build, deploys it and puts it on HTTPS. Every push after that deploys on its own.
- **Fixes failed deploys.** It reads the build log, fixes what it can (the builder, the source folder, the port, a variable), deploys again and follows the build. When the fix is yours to make, it says what to change.
- **Works on your servers.** It runs commands over SSH and reads what they print. Commands that only look, like disk space, containers and logs, run at once. A command that changes the server shows you the exact command and why, and nothing runs until you click Run command.
- **Checks from outside.** DNS, websites, certificates and ports, the way your visitors see them.
- **Never sees your secrets.** Variable values, passwords and tokens are hidden from the model, including in what a server sends back.
- **Stays inside your rules.** Agent policies decide what it may do in a workspace. Production is off until an owner or admin turns it on by typing a confirmation, and every command it runs on a server is recorded.

It runs on your own key from OpenRouter, OpenAI, Anthropic, Google, xAI or Mistral. Everything the Agent does, you can see and do yourself in the dashboard, and the dashboard works without it.

<hr>

## Dashboard preview

Every picture is from the [live demo](https://nearzero.dev/demo), with sample data.

### Projects

<img src=".github/assets/screens/projects.png" width="1440" alt="A project's services, each with its state and address" />

### Deploys

<img src=".github/assets/screens/deployments.png" width="1440" alt="Every deploy, with its service, its state and the commit it came from" />

### Servers

<img src=".github/assets/screens/servers.png" width="1440" alt="The servers of a workspace, each with its state and the number of services on it" />

### Backups

<img src=".github/assets/screens/backups.png" width="1440" alt="A database's scheduled backup: when it runs, where it goes, how many copies are kept and how the last run went" />

### Request analytics

<img src=".github/assets/screens/analytics.png" width="1440" alt="Requests, server errors and response times over a day, by project, host and country" />

### Audit log

<img src=".github/assets/screens/audit-log.png" width="1440" alt="The audit log: who did what, when and from where" />

<hr>

## Open source, and yours to keep

- **AGPL 3.0.** Use it, change it and run it anywhere, for free. If you offer a changed version to other people, over a network too, you share your changes under the same license.
- **Nothing is metered.** Your bill is the servers you picked, and teammates are free.
- **Plain Docker underneath.** Your apps are ordinary containers, so you can leave whenever you like.
- **No telemetry.** Nearzero collects no usage data.

<hr>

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
