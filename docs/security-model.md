# Security model

The agent lets Blokay work with databases that must never be exposed. These are its design goals:

1. **No inbound access.** Nothing listens on the network.
2. **No credentials in the cloud.** Database passwords stay on the customer's server.
3. **Local control.** The rules that limit what can run are enforced on the agent. Blokay cannot change them, even if it is compromised.
4. **Least data out.** Only final results leave the network.
5. **Verifiable.** The code is open source, releases are reproducible from tags and attested, and every executed code version is kept readable locally.

## Trust boundaries

```mermaid
flowchart LR
  subgraph C["Customer (trusted)"]
    Y["agent.yaml / agent.env<br/>(root-owned)"]
    A["blokay-agent"]
    subgraph X["Runtime child (untrusted code)"]
      I["V8 isolate"]
    end
    D[("Databases")]
  end
  B["Blokay cloud<br/>(semi-trusted)"]
  Y --> A
  A --> X
  X --> D
  B <-->|"TLS + signed both ways"| A
```

- **Blokay is semi-trusted.** It decides *what* to run, within the limits you set. It never decides *where* to connect or *with which credentials*. It can't relax your rules.
- **Block code is untrusted.**
  - It runs in a V8 isolate inside a separate process. That process has a minimal environment and a memory limit.
  - The code has no Node.js APIs: no filesystem, no processes, no raw sockets.
  - It can only query through the runtime's SQL API, which applies the rules, and fetch through the safe-fetch API.

## Keys and signatures

| Key | Where it is created | Where the private half lives | Used for |
|---|---|---|---|
| Agent key (Ed25519) | On the server, at `register` | `/var/lib/blokay-agent/identity.json` (0600) | Signing every request to Blokay |
| Blokay job key (Ed25519) | Blokay | Blokay servers | Signing every job. The agent pins the public half at registration |
| Install token (`bkit_…`) | Blokay | Shown once. Blokay stores only its SHA-256 | Registering a single agent, within 1 hour |

**Request signature** is computed over:

```
POST\n<path>\n<unix ms>\n<sha256(body)>
```

Blokay rejects a request when:
- the clock differs by more than 5 minutes;
- the signature doesn't verify;
- the agent is unknown or revoked.

**Job signature** is computed over:

```
blokay-job-v2\n<agent id>\n<job id>\n<op>\n<issuedAt>\n<exact payload JSON>
```

The agent verifies it before it even parses the payload. Because the signature covers the target agent and the issue time, and the agent remembers the ids it has seen, a job cannot be replayed (it expires after 10 minutes) or redirected to another agent, even by someone who can write to Blokay's job queue but doesn't hold the signing key. The pinned key is never replaced from the network. If Blokay announces a different key, the agent logs an error and keeps rejecting jobs until it is registered again.

**Why not mTLS?** Corporate proxies often terminate TLS, which breaks mTLS. Signing at the application layer works through any HTTPS proxy and gives the same guarantees:
- requests are authenticated per agent;
- revocation is instant;
- there are no long-lived bearer secrets on the wire.

## Install token

The token can pass through an LLM provider, because the install prompt contains it. That is acceptable because:
- it is single use, and it is burned atomically when an agent registers;
- it expires in 1 hour;
- it only registers an agent in one workspace. It grants no data access;
- the agent it creates still serves only the datasources listed in your `agent.yaml`, and Blokay accepts only datasources of that workspace whose connection type is "My own infrastructure".

The database password is never in the prompt. The prompt explicitly forbids the assistant from asking for it.

## Isolation of block code

| Control | Implementation |
|---|---|
| Separate process | One child process for the agent (`src/runtime/pool.ts`). Its environment is filtered to a short allowlist (`helpers/sandbox.ts`): no passwords, no identity. The child receives each connection (password included) over IPC to open its database pool. Block code inside the isolate cannot read it, but the child runs as the same `blokay-agent` user, so an escape from the V8 isolate would reach what that user can read. That is why the database user should have only the grants Blokay needs |
| Isolate | `isolated-vm` with a memory limit. Execution timeout = min(Blokay, `limits.timeout_seconds`). An isolate that stops responding is discarded |
| Network | Only through the runtime's `fetch`. Every hop, redirects included, is validated (`helpers/safe-fetch.ts`): link-local and metadata addresses (169.254.0.0/16, fe80::/10) are always blocked. Without `allow.fetch`, private ranges and loopback are blocked too. With it, only the listed hosts are allowed. The address is checked at connect time, on the IP the socket actually uses, so DNS rebinding doesn't get around it |
| Database | Only through the runtime's query API, and only with SQL text. Statements are classified and checked against `allow.operations`. When `blocked_tables` or `mask` apply, each block query also goes through the same `EXPLAIN` guard as direct SQL (real tables, even through views or aliases; masked columns only selected as is) and runs as a single statement. Dynamic SQL (`EXECUTE`, `PREPARE`, `sp_executesql`, `query_to_xml`, MySQL `/*! */`…) is rejected |
| Resources | Memory of the child is capped at 2 GB whatever Blokay asks. Every job has a local timeout (`limits.timeout_seconds`), direct SQL and grid transactions included. The unit sets `MemoryMax=4G` and `TasksMax=512` |

## Hardened service

The systemd unit runs as the unprivileged `blokay-agent` user with these settings:

```ini
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=/var/lib/blokay-agent /var/log/blokay-agent
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
ProtectProc=invisible
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
RestrictNamespaces=yes
CapabilityBoundingSet=
SystemCallFilter=@system-service
MemoryMax=4G
TasksMax=512
UMask=0027
```

`IPAddressDeny=169.254.0.0/16 fe80::/10` is included, commented out. Enable it unless the agent uses IAM database auth through the instance metadata service.

`MemoryDenyWriteExecute` is not set, because the V8 JIT needs writable and executable memory.

## Revocation

Revoking an agent in Blokay takes effect on its next request:
- the request gets `403 revoked`;
- its pending jobs fail;
- its datasources wait for another agent.

The agent then exits with code 78, and `RestartPreventExitStatus=78` keeps systemd from restarting it. To come back, install it again with a new token.

## Supply chain

- Releases are built only by [`.github/workflows/release.yml`](../.github/workflows/release.yml), from a `v*` tag, on GitHub-hosted runners, inside a Debian container pinned by digest.
- The job that installs dependencies cannot sign: provenance is attested by a separate job that only receives the built tarballs.
- `install.sh` verifies the attestation with `gh` when a recent one is installed. Otherwise it asks GitHub's API whether an attestation exists for that exact file, and refuses to install when there is none.
- Every artifact has a SHA-256 in `SHA256SUMS` and a signed [build provenance attestation](https://docs.github.com/actions/security-for-github-actions/using-artifact-attestations).
- Third-party actions are pinned by commit SHA. Workflows request least-privilege permissions.
- Dependabot, CodeQL (`security-extended`), `pnpm audit` and shellcheck run on every change.
- `main` is protected and changes need a review from CODEOWNERS.

To verify a download:

```sh
sha256sum -c --ignore-missing SHA256SUMS
gh attestation verify blokay-agent-linux-x64.tar.gz --repo blokay-llc/agent
```

## What the agent sends to Blokay

| Sent | Not sent |
|---|---|
| Hello: version, hostname, platform, ids of the datasources it serves, engine, counts of stored versions | Connection URLs, hosts, users, passwords, `agent.yaml` contents |
| Results of jobs (final block result, monitor verdict, rows of direct queries, capped and masked) | Intermediate query results inside blocks and monitors |
| Errors returned by the database driver (they can include table or column names) | Environment variables, files |

## Reporting

Report vulnerabilities privately as described in [SECURITY.md](../SECURITY.md).
