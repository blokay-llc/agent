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
sudo blokay-agent update                    # latest release
sudo blokay-agent update --version v0.2.0   # or a specific one
```

What it does:
1. Downloads that release's `install.sh` and `SHA256SUMS`, and verifies `install.sh` the same way the installer verifies the tarball: checksum, then build attestation.
2. Runs it with `--version`. The installer:
   - verifies and installs the new version next to the old one in `/opt/blokay-agent/<version>`;
   - keeps `agent.yaml`, `agent.env` and the identity;
   - switches `current` and restarts the service.
3. Waits up to 90 s for the new version to stay up and be accepted by Blokay.
   - If it crashes or keeps restarting, it switches back to the previous version and exits with an error.
   - If it runs but Blokay is not reachable (network, proxy), it keeps the new version, warns you and keeps retrying on its own.

Blokay shows when a new version is available, with this command and a link to the release notes. Agents older than 0.2.0 don't have `update`: rerun the installer without `--token` (`curl -fsSL https://github.com/blokay-llc/agent/releases/latest/download/install.sh -o install.sh && sudo sh install.sh`).

### Roll back

```sh
blokay-agent versions          # installed versions, which one runs, which one is "previous"
sudo blokay-agent rollback     # switch to the previous version and restart
```

### Automatic updates (opt-in)

Off by default: your team decides when new code runs in your network.

```sh
sudo blokay-agent auto-update on      # enable
sudo blokay-agent auto-update status  # on/off and next run
sudo blokay-agent auto-update off     # disable
journalctl -u blokay-agent-update     # history
```

When on, a systemd timer (`blokay-agent-update.timer`) runs `blokay-agent update --auto` once a night, between 03:00 and 05:00 server time (randomized, so a fleet doesn't update all at once). It goes through the same verification and health check, with automatic rollback. It applies only releases with the same major version; a new major waits for you to run `sudo blokay-agent update`. Upgrades keep whatever you chose.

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
