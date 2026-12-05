# Configuration reference

The agent reads `/etc/blokay-agent/agent.yaml`, or the file given by `BLOKAY_AGENT_CONFIG`, plus environment variables from `/etc/blokay-agent/agent.env` (`BLOKAY_AGENT_ENV`). After editing, validate the file and reload:

```sh
sudo -u blokay-agent blokay-agent check-config
sudo systemctl reload blokay-agent
```

If the new file has errors, the agent keeps the previous configuration and logs the problem.

## Top level

| Key | Type | Default | Description |
|---|---|---|---|
| `name` | string | hostname | How the agent shows up in Blokay (used at registration) |
| `server` | URL | `https://app.blokay.com` | Blokay API. Must be `https://` |
| `defaults` | map | | Rules that apply to every connection |
| `connections` | list | `[]` | One entry per datasource |
| `log.file` | path | none | One JSON line per execution, in addition to journald |

## Rules (`defaults` and each connection)

A connection inherits `defaults` and can override any rule. Lists are merged: `blocked_tables` and `mask` add to the defaults.

| Key | Type | Default | Description |
|---|---|---|---|
| `allow.operations` | list | `[select]` | Allowed SQL kinds: `select`, `insert`, `update`, `delete`, `ddl` (CREATE, ALTER, DROP, TRUNCATE…) |
| `allow.blocked_tables` | list | `[]` | Tables nobody can use through this agent, also hidden from the schema Blokay reads. Names may be schema-qualified. Checked with `EXPLAIN`, so views and aliases count; dynamic SQL is rejected while this is set |
| `mask` | list or map | `[]` | Columns that never leave unmasked: `[users.email, users.document]` or `{ users: [email, document] }`. They can only be selected as is (and come back masked). Filtering, joining, sorting or transforming them is rejected, in blocks and in direct SQL |
| `allow.direct_sql` | bool | `true` | `false`: only blocks and monitors. The SQL editor, the AI assistant and MCP cannot send free SQL |
| `allow.fetch` | list | public internet | Only in `defaults`. Hosts block code may call. `*.example.com` matches subdomains. `[]` allows none |
| `approve_new_versions` | bool | `false` | Only in `defaults` or top level. New block or monitor versions wait for `blokay-agent approve` |
| `limits.max_rows` | int | `50000` | Rows returned by a direct query (the result is marked `truncated`) |
| `limits.timeout_seconds` | int | `60` | Maximum duration of a block, monitor, direct query or grid transaction |

## Connections

```yaml
connections:
  - datasource: 123                                     # numeric id shown in Blokay
    database: postgres://blokay_ro@10.0.0.5:5432/app    # no password here
    password_env: MY_VAR                                # optional; default BLOKAY_DS_123_PASSWORD
    timezone: "-05:00"                                  # optional (MySQL)
    sandbox:                                            # optional, used by Blokay sandbox keys
      database: postgres://blokay_ro@10.0.0.6:5432/app_test   # password: BLOKAY_DS_123_SANDBOX_PASSWORD
    allow:
      operations: [select]
      blocked_tables: [payroll]
      direct_sql: true
    mask: [users.document]
    limits:
      max_rows: 10000
```

| Engine | URL scheme | Default port |
|---|---|---|
| PostgreSQL | `postgres://`, `postgresql://` | 5432 |
| MySQL | `mysql://` | 3306 |
| MariaDB | `mariadb://` | 3306 |
| SQL Server | `sqlserver://`, `mssql://` | 1433 |
| Oracle | `oracle://` (path = service name) | 1521 |

URL-encode special characters in users or database names (`my%40user`). A password inside the URL is rejected on purpose.

**If a password variable is missing,** that connection is skipped and a warning is logged. The other connections keep working, and `check-config` exits with code 1.

## Passwords

`/etc/blokay-agent/agent.env` is read by systemd and by the CLI:

```sh
BLOKAY_DS_123_PASSWORD=...
BLOKAY_DS_123_SANDBOX_PASSWORD=...
```

The file belongs to `root:blokay-agent` with mode `640`. You can also inject the variables some other way, for example with a systemd drop-in that loads them from your secret manager:

```ini
# /etc/systemd/system/blokay-agent.service.d/secrets.conf
[Service]
EnvironmentFile=/run/secrets/blokay-agent.env
```

## Examples

**Read-only reporting database, no free SQL:**

```yaml
defaults:
  allow: { operations: [select], direct_sql: false, fetch: [] }
connections:
  - datasource: 41
    database: mysql://reports@10.1.0.20/warehouse
```

**Operations database where admins fix data from Blokay:**

```yaml
defaults:
  approve_new_versions: true
connections:
  - datasource: 42
    database: postgres://ops@db.internal/app
    allow:
      operations: [select, insert, update]
      blocked_tables: [auth_tokens, payroll]
    mask: [customers.document, customers.phone]
```

## Environment variables of the agent itself

| Variable | Default | |
|---|---|---|
| `BLOKAY_AGENT_CONFIG` | `/etc/blokay-agent/agent.yaml` | Config file |
| `BLOKAY_AGENT_ENV` | `/etc/blokay-agent/agent.env` | Extra env file (loaded without overriding existing variables) |
| `BLOKAY_AGENT_DATA` | `/var/lib/blokay-agent` | Identity, local store, temp files |
| `BLOKAY_AGENT_DEBUG` | | `1` enables debug logs |
| `HTTPS_PROXY` | | Honored when Node's env proxy is enabled (`NODE_USE_ENV_PROXY=1`) |
