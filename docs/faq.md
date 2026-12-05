# FAQ

**Does the agent open any port?**
No. It only makes outbound HTTPS requests to `app.blokay.com`.

**Can Blokay read my database password?**
No. The password lives in an environment variable on your server. It is never sent to Blokay, and it isn't even passed to the process that runs block code: that process gets the connection only for the job that needs it.

**Can Blokay make the agent run an `UPDATE` if I only allowed `select`?**
No. `allow.operations` is checked on the agent before the statement reaches your database, and Blokay cannot change `agent.yaml`.

**What if Blokay is hacked?**
An attacker who controls Blokay could ask your agent to run queries within the limits you set: only the operations, tables and columns you allowed, masked as you configured. Your password and network stay closed. To limit exposure further:
- set `direct_sql: false`;
- set `approve_new_versions: true`;
- give the database user the minimum privileges.

Revoking the agent cuts everything off.

**What data leaves my network?**
Only final results:
- what a view shows;
- a monitor's verdict;
- the rows of a query a person ran, capped by `max_rows` and masked.

Intermediate queries stay inside your network.

**What happens if the connection to Blokay drops?**
The agent retries a few seconds later. The wait grows up to 30 s, and it keeps retrying until it reconnects. No action is needed. While it is disconnected, views and queries on its databases show "agent not connected".

**Does it update itself?**
Not unless you turn it on. Blokay tells you when a new version exists and gives you the command: `sudo blokay-agent update`. To update automatically, run `sudo blokay-agent auto-update on`. It checks once a night, applies only the same major version, and rolls back if the new version doesn't stay up.

**Can one agent serve several databases?**
Yes. Add one entry per datasource to `connections`. You can also run several agents for the same databases for high availability.

**Which systems are supported?**
Linux x86_64 and arm64 with systemd and glibc 2.31+. Alpine (musl), Windows and macOS are not supported yet.

**Can I run it in Docker or Kubernetes?**
Not officially yet. The agent itself has no special requirements beyond Node 22 and a writable data directory.

**How do I audit what ran?**
You have two sources:
- `log.file` (and journald) records every execution;
- `/var/lib/blokay-agent/store/` keeps the exact code of every block and monitor version that ran.

**Is it really open source?**
Yes, under AGPL-3.0. The binary you install is built from this repository by GitHub Actions, and you can verify its provenance with `gh attestation verify`.
