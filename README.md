<h1 align="center">Blokay agent</h1>

<p align="center">
  Run <a href="https://blokay.com">Blokay</a> on top of your databases <b>without exposing them</b>.<br/>
  The agent lives in your network, next to your databases. It only connects outbound, and your database passwords never leave your servers.
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#security-model">Security</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="docs/">Docs</a>
</p>

---

## Why

Blokay builds internal tools (views, monitors, AI assistants, MCP for Claude and other agents) on top of your company databases. To do that, something has to talk to the database. Blokay offers four connection types:

| Connection type | Where the code runs | What you open | Where the password lives |
|---|---|---|---|
| Enter credentials | Blokay cloud | Database port, allowed only from Blokay's IP | Blokay (encrypted) |
| Access through SSH | Blokay cloud | SSH to a bastion | Blokay (encrypted) |
| IAM (AWS RDS/Aurora) | Blokay cloud | Database port | Nowhere (temporary tokens) |
| **My own infrastructure (this agent)** | **Your server** | **Nothing** | **Your server** |

With the agent, your security team keeps control:
- your firewall stays as it is;
- your database user and password stay on your servers;
- the rules live in your configuration file;
- you get a readable copy of the code that runs, and your own log.

## How it works

```mermaid
flowchart LR
  subgraph net["Your network"]
    direction LR
    A["blokay-agent<br/><small>systemd service</small>"]
    DB1[("PostgreSQL")]
    DB2[("MySQL")]
    CFG["/etc/blokay-agent/agent.yaml<br/>agent.env (passwords)"]
    A -- "SQL, local pool" --> DB1
    A -- "SQL, local pool" --> DB2
    CFG -. read .-> A
  end
  subgraph cloud["Blokay cloud"]
    API["app.blokay.com"]
  end
  A == "HTTPS 443, outbound only<br/>signed long-poll" ==> API
  U(["Your team<br/>views, SQL editor, AI, MCP"]) --> API
```

1. **Install** the agent on a Linux server that can reach your databases. It registers with a one-time token and generates its own Ed25519 key. The private half never leaves the server.
2. **Connect.** The agent opens an HTTPS connection to Blokay and waits for work (long polling, about 25 s per request). No inbound port is ever opened.
3. **Run.** When someone opens a view, runs a query or a monitor fires, Blokay signs a job and hands it to the agent. The agent verifies the signature, then applies **your** local rules. It fills in the database connection from `agent.yaml`, runs the work, and sends back only the result.

```mermaid
sequenceDiagram
  autonumber
  participant U as User in Blokay
  participant B as Blokay cloud
  participant A as blokay-agent (your server)
  participant D as Your database
  A->>B: POST /v1/agent/poll (signed by the agent)
  U->>B: open a view / run SQL
  B-->>A: job {op, payload} signed by Blokay
  A->>A: verify signature · apply agent.yaml rules<br/>inject local connection (password from env)
  A->>D: queries (stay inside your network)
  D-->>A: rows
  A->>A: mask columns · cap rows · write local log
  A->>B: POST /v1/agent/result (only the final result)
  B-->>U: result
```

### What leaves your network, and what doesn't

| | Stays in your network | Goes to Blokay |
|---|---|---|
| Database host, user, password | ✅ always | ❌ never |
| Intermediate queries inside a block or monitor | ✅ | ❌ |
| Final result of a block (what the view shows) | | ✅ |
| Verdict of a monitor | | ✅ |
| Rows of a query a person ran (SQL editor, assistant, MCP) | | ✅ capped by `max_rows`, masked |

A monitor that scans 2 million transactions sends back "alert: 14 unreconciled", not the 2 million rows.

### Always connected

```mermaid
stateDiagram-v2
  [*] --> Hello: start / reload
  Hello --> Polling: accepted
  Polling --> Polling: jobs or empty (25 s)
  Polling --> Waiting: network error · timeout · 5xx · clock skew
  Hello --> Waiting: network error · 5xx
  Waiting --> Hello: retry after 2s → 4s → 8s … max 30s (± jitter)
  Polling --> Stopped: 403 revoked
  Hello --> Stopped: 401 unknown agent
  Stopped --> [*]: exit 78 (systemd does not restart)
```

If the network drops or Blokay has an outage, the agent waits a few seconds and tries again. The wait grows up to 30 s, with jitter so a fleet of agents doesn't stampede. It keeps retrying forever. When it reconnects, it greets Blokay again (`hello`) and carries on, with no action from you. Results that couldn't be delivered are retried for up to 5 minutes. Only a revoked agent stops for good.

## Security model

| Threat | What protects you |
|---|---|
| Someone scans or attacks your database from the internet | Nothing is exposed: the agent only makes outbound HTTPS calls |
| Blokay is breached and the attacker reads its database | No database credentials are stored there for agent datasources |
| A forged job is injected into the agent | Every job carries an Ed25519 signature from the Blokay key pinned at registration. A job that doesn't verify is rejected before it is parsed |
| Blokay (or someone inside it) asks for more than you allowed | Local rules in `agent.yaml` are enforced **on the agent**: allowed SQL operations, blocked tables, masked columns, no ad-hoc SQL, row and time limits. Blokay cannot read or change that file |
| New, unreviewed code runs against your data | With `approve_new_versions: true`, every new block or monitor version waits for `blokay-agent approve` on the server. Every version is kept readable on disk |
| Block code tries to exfiltrate data or reach your internal network | Code runs in a V8 isolate, in a child process with a minimal environment (no passwords). Outbound HTTP is limited to `allow.fetch`, or to public hosts only. Link-local and cloud metadata addresses are always blocked |
| The agent's identity is stolen or the server is retired | Revoke it in Blokay and it is cut off immediately. Requests are time-stamped and signed, and old signatures are rejected |
| A tampered release | Releases are built only by GitHub Actions from a tag, with SHA-256 checksums and a signed build-provenance attestation (`gh attestation verify`) |

More detail: [docs/security-model.md](docs/security-model.md) · Report a vulnerability: [SECURITY.md](SECURITY.md).

## Install

**Requirements:**
- Linux x86_64 or arm64 with systemd and glibc ≥ 2.31 (Ubuntu 20.04+, Debian 11+, RHEL/Rocky/Alma 9+, Amazon Linux 2023);
- outbound HTTPS to `app.blokay.com`;
- network access to your databases.

In Blokay, go to **Datasources → Create → My own infrastructure**. Blokay gives you two ways to install:
- a ready-to-paste prompt for the LLM you use on that server (Claude Code, Codex, Cursor…);
- the manual commands.

Both include a one-time install token. The manual path looks like this:

```sh
curl -fsSL https://github.com/blokay-llc/agent/releases/latest/download/install.sh -o install.sh
less install.sh   # short and commented; read it
sudo sh install.sh --token bkit_… --datasource 123 \
  --database postgres://blokay_ro@10.0.0.5:5432/app
```

Then put the password **on the server**, never in a chat:

```sh
sudoedit /etc/blokay-agent/agent.env          # BLOKAY_DS_123_PASSWORD=...
sudo -u blokay-agent blokay-agent check-config
sudo systemctl reload blokay-agent
sudo -u blokay-agent blokay-agent status
```

What the installer does:
- downloads the release for your CPU from this repository and verifies its checksum and its build attestation (signature checked locally with a recent `gh`; otherwise GitHub must list an attestation for that exact file, or the install stops);
- installs it under `/opt/blokay-agent`;
- creates the unprivileged `blokay-agent` user;
- writes the configuration only if it doesn't exist;
- registers the agent and starts the hardened systemd service.

To upgrade, run `sudo blokay-agent update`. It verifies the release, keeps your configuration and identity, and checks that the new version stays up and connects. If it doesn't, it rolls back on its own. `sudo blokay-agent rollback` returns to the previous version. Automatic nightly updates are opt-in: `sudo blokay-agent auto-update on`. Full guide: [docs/operations.md](docs/operations.md).

## Configuration

`/etc/blokay-agent/agent.yaml` (full reference in [docs/configuration.md](docs/configuration.md) and [agent.example.yaml](agent.example.yaml)):

```yaml
name: srv-prod-01
defaults:
  allow:
    operations: [select]          # anything else is rejected, even if Blokay asks
    direct_sql: true              # false = only blocks and monitors
    fetch: [api.vendor.com]       # hosts block code may call
  approve_new_versions: false
  limits: { max_rows: 50000, timeout_seconds: 60 }

connections:                      # one per Blokay datasource; one agent can serve many
  - datasource: 123
    database: postgres://blokay_ro@10.0.0.5:5432/app   # password: BLOKAY_DS_123_PASSWORD
    allow:
      blocked_tables: [salaries]
    mask: [users.document, users.email]

log:
  file: /var/log/blokay-agent/executions.log
```

Apply changes with `sudo systemctl reload blokay-agent`. Running work is not interrupted.

## Commands

| Command | |
|---|---|
| `blokay-agent run` | What the service runs |
| `blokay-agent register --token …` | Register this machine (the installer does it) |
| `blokay-agent status` | Identity, connections, reachability, local copy |
| `blokay-agent check-config` | Validate `agent.yaml` and the password variables |
| `blokay-agent pending` / `approve <hash>\|--all` | Review and approve new code versions |
| `blokay-agent version` | |
| `sudo blokay-agent update [--version vX.Y.Z]` | Upgrade (verified, health-checked, automatic rollback) |
| `sudo blokay-agent rollback` · `blokay-agent versions` | Return to the previous version · list installed versions |
| `sudo blokay-agent auto-update on\|off\|status` | Opt-in nightly updates within the same major version |

Logs: `journalctl -u blokay-agent -f`, plus one JSON line per execution in `log.file`.

## Documentation

| | |
|---|---|
| [docs/architecture.md](docs/architecture.md) | Components, process model, job lifecycle, high availability |
| [docs/security-model.md](docs/security-model.md) | Threat model, keys and signatures, isolation, hardening, verification |
| [docs/configuration.md](docs/configuration.md) | Every `agent.yaml` key, engines, sandbox connections, examples |
| [docs/operations.md](docs/operations.md) | Install, upgrade, reload, monitoring, revocation, troubleshooting, uninstall |
| [docs/faq.md](docs/faq.md) | Common questions from security and platform teams |
| [PROTOCOL.md](PROTOCOL.md) | Wire protocol between the agent and Blokay |

## Development

```sh
pnpm install
pnpm typecheck && pnpm test
BLOKAY_AGENT_CONFIG=./agent.yaml BLOKAY_AGENT_DATA=./tmp pnpm dev run
```

- `src/agent/` holds the agent: the connection loop, configuration, rules, signing, the local store and the CLI.
- `src/runtime/` holds the execution engine (isolates, database drivers, SQL guard). It is the same engine Blokay runs in its cloud.

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[AGPL-3.0](LICENSE) © Blokay
