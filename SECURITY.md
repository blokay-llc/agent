# Security policy

## Reporting a vulnerability

Do **not** open a public issue. Report it privately through
[GitHub Security Advisories](https://github.com/blokay-llc/agent/security/advisories/new). We acknowledge reports
within 2 business days and keep you informed until there is a fix. We credit researchers who want it.

Only the latest release is supported. Fixes ship as new releases, and the release notes say when an upgrade is urgent.

## Threat model (summary)

| Asset | Protection |
|---|---|
| Database passwords | Kept only on the server (`/etc/blokay-agent/agent.env`, `640 root:blokay-agent`) and never sent to Blokay. The runtime child gets them over IPC to open its pool, but not in its environment, and block code inside the isolate can't read them. An isolate escape would run as `blokay-agent`, so give the database user only the grants Blokay needs |
| The database network | The agent opens no port. It only connects outbound to Blokay over HTTPS |
| What Blokay can run | Jobs must carry a valid Ed25519 signature from the Blokay key pinned at registration. The signature covers the target agent and the issue time, so jobs expire after 10 minutes and are never run twice. Local rules (`allow.*`, `mask`, `limits`) are applied on the agent, and Blokay cannot change them |
| Agent identity | Ed25519 key generated on the server (`/var/lib/blokay-agent/identity.json`, `600`). Requests are signed and time-stamped, and Blokay rejects skew over 5 minutes. Revoking in Blokay cuts access immediately |
| Block code | Runs in a V8 isolate inside a child process with a minimal environment. Its queries pass the same `EXPLAIN` guard as direct SQL when local rules apply. Outbound HTTP from blocks never reaches link-local or metadata addresses, even through DNS rebinding. It reaches only public hosts, or only `allow.fetch` hosts when set |
| The install token | One-time use, expires in 1 hour, only registers an agent, and grants no data access. The installer passes it to `register` through the environment, not the command line |
| Releases | Built only by GitHub Actions from a tag. Published with SHA-256 sums and a signed build-provenance attestation. Actions are pinned by commit SHA |

The systemd unit runs as an unprivileged user and applies the following hardening: `ProtectSystem=strict`,
`NoNewPrivileges`, no capabilities, restricted address families, a system-call filter and memory/task caps.

**Defense in depth.** The agent's rules are a second line of defense. The first is the database account in `agent.yaml`:
- give it read-only access where you can;
- revoke the tables Blokay must never see;
- prefer column grants or views for sensitive columns.

## Repository settings (maintainers)

- Ruleset on `main`: status checks `test` (CI) and `analyze` (CodeQL) are required; force pushes and deletions are
  blocked. Only repository admins can bypass it.
- Ruleset on `v*` tags: release tags cannot be moved or deleted.
- CODEOWNERS covers every path, with extra attention on `install.sh`, `scripts/`, `packaging/` and `.github/`.
- Secret scanning and push protection are on. Dependabot alerts and security updates are on. Private vulnerability
  reporting is on.
- The default `GITHUB_TOKEN` is read-only. Workflows request only the permissions they need.
