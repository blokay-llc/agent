# Operations

## Install

See the [README](../README.md#install). The installer accepts:

| Flag | |
|---|---|
| `--token <bkit_…>` | One-time token from Blokay. Not needed to upgrade |
| `--datasource <id>` | Adds that connection to a new `agent.yaml` |
| `--database <url>` | Its URL, without the password |
| `--name <name>` | Name in Blokay (default: hostname) |
| `--url <https://…>` | Blokay API (default `https://app.blokay.com`) |
| `--version <vX.Y.Z>` | Install a specific release (default: latest) |
| `--no-start` | Don't start the service |

What it creates:

```
/opt/blokay-agent/<version>/          bundled Node.js + agent (root-owned, read-only)
/opt/blokay-agent/current -> <version>
/usr/local/bin/blokay-agent           wrapper
/etc/blokay-agent/agent.yaml          640 root:blokay-agent (only if missing)
/etc/blokay-agent/agent.env           640 root:blokay-agent (only if missing)
/var/lib/blokay-agent/                700 blokay-agent
/var/log/blokay-agent/                750 blokay-agent
/etc/systemd/system/blokay-agent.service
```

## Register again

You need to register again in these cases:
- the agent was revoked;
- `identity.json` was lost;
- Blokay rotated its signing key.

Get a new token in Blokay, then run:

```sh
sudo -u blokay-agent blokay-agent register --token bkit_… --force
sudo systemctl restart blokay-agent
```

## Upgrade

```sh
curl -fsSL https://github.com/blokay-llc/agent/releases/latest/download/install.sh -o install.sh
sudo sh install.sh            # no --token: keeps config and identity
```

Blokay shows when a newer version exists, but the agent never updates itself. Older versions stay in `/opt/blokay-agent/` for a quick rollback:

```sh
sudo ln -sfn /opt/blokay-agent/<old> /opt/blokay-agent/current
sudo systemctl restart blokay-agent
```

## Reload the configuration

```sh
sudo systemctl reload blokay-agent     # SIGHUP: re-reads agent.yaml and agent.env, greets Blokay again
```

Running jobs are not interrupted.

## Monitoring

| Signal | How |
|---|---|
| Service up | `systemctl is-active blokay-agent` |
| Connected to Blokay | `sudo -u blokay-agent blokay-agent status`, or the green dot in Blokay → Datasources → Agents |
| Reconnects | `journalctl -u blokay-agent | grep "Blokay unreachable"` (each line has `attempt` and `retryInSeconds`) |
| Executions | `log.file`: JSON with `op`, `datasources`, `block`/`monitor`/`sql`, `status`, `error`, `rows`, `ms` |
| Pending approvals | `blokay-agent pending`, and the counter in Blokay |

Example execution line:

```json
{"time":"2026-12-05T15:46:41.581Z","level":"info","msg":"execution","op":"sql-execute","ms":38,"datasources":[123],"sql":"select id, total from orders limit 50","user":17,"status":"ok","rows":50}
```

## High availability

Install a second agent on another server with the same `connections`. Blokay balances jobs between online agents. To drain one, stop its service. Revoking it is only for when you retire it.

## Revoke and uninstall

1. In Blokay, go to **Datasources → Agents → Revoke**. The agent stops immediately.
2. On the server:

```sh
sudo systemctl disable --now blokay-agent
sudo rm -rf /opt/blokay-agent /usr/local/bin/blokay-agent /etc/systemd/system/blokay-agent.service \
  /var/lib/blokay-agent /var/log/blokay-agent /etc/blokay-agent
sudo userdel blokay-agent
sudo systemctl daemon-reload
```

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Blokay shows "waiting for agent" | The service isn't running, or the datasource id is not in `connections`. Run `blokay-agent status` |
| "Blokay rejected this datasource: its connection type is not…" | In Blokay, the datasource is not "My own infrastructure". Change its connection type |
| `clock out of sync` | Fix NTP (`timedatectl`). The agent keeps retrying meanwhile |
| `Cannot reach Blokay: … ENOTFOUND / ECONNREFUSED` | DNS or outbound firewall. Allow HTTPS to `app.blokay.com` |
| Exit code 78 | Revoked or not registered. Register again |
| Red "No connection" in Blokay | Wrong host, port, user or password. Check `agent.env` and run `check-config` |
| `AGENT_PENDING_APPROVAL` | `approve_new_versions` is on. Review with `blokay-agent pending` and `approve` |
| `BLOCKED_OPERATION` / `AGENT_BLOCKED_TABLE` | Your local rules rejected the query. This is working as intended |
| `FETCH_NOT_ALLOWED` | Add the host to `allow.fetch` if you trust it |
