# Architecture

## Components

```mermaid
flowchart TB
  subgraph host["Your Linux server"]
    direction TB
    SD["systemd: blokay-agent.service<br/>user blokay-agent · hardened"]
    subgraph main["blokay-agent (main process)"]
      L["loop.ts<br/>hello · long-poll · reconnect"]
      J["jobs.ts<br/>verify · rules · inject connection"]
      S["store.ts<br/>local copy · approvals"]
      LG["log.ts<br/>journald + log.file"]
    end
    subgraph rt["runtime (child process per company)"]
      ISO["V8 isolate (isolated-vm)<br/>block / monitor code"]
      POOL["DB pools<br/>pg · mysql2 · mssql · oracledb"]
      G["SQL guard<br/>operations · tables · masks"]
    end
    SD --> main
    L --> J --> rt
    J --> S
    J --> LG
    ISO --> G --> POOL
  end
  POOL --> DB[("Your databases")]
  L <== "HTTPS 443 (outbound)" ==> B["Blokay cloud"]
```

| Part | Path | Role |
|---|---|---|
| CLI | `src/agent/main.ts` | `run`, `register`, `status`, `check-config`, `pending`, `approve` |
| Connection loop | `src/agent/loop.ts` | Persistent connection: hello, long-poll, reconnect with backoff, result delivery |
| Job runner | `src/agent/jobs.ts` | Applies `agent.yaml` rules, injects local connections, approval, dispatches to the runtime |
| Configuration | `src/agent/config.ts` | Parses and validates `agent.yaml`; passwords from the environment |
| Identity | `src/agent/identity.ts` | Ed25519 keys, request signing, job signature verification |
| Local store | `src/agent/store.ts` | Readable copy of every code version, approvals |
| Runtime | `src/runtime/` | Process pool, isolates, database drivers, SQL guard, masking, safe fetch |

## Process model

- **Main process** (`blokay-agent`). It holds the identity key and the configuration, and talks to Blokay. It never runs customer code.
- **Runtime child process**, one per company (`blokay-agent-runtime`). It runs block and monitor code inside a V8 isolate with a memory limit, and keeps persistent connection pools to your databases.
  - It receives only a minimal environment: no database passwords and no identity key. A connection reaches the child only inside the job that needs it.
  - If it crashes or hangs, it is replaced on the next job. It is released after 60 minutes idle.

## Job lifecycle

```mermaid
flowchart LR
  P["poll returns job"] --> V{"signature<br/>valid?"}
  V -- no --> R1["reject:<br/>AGENT_BAD_SIGNATURE"]
  V -- yes --> T{"op"}
  T -- "execute / monitor" --> C["save local copy"] --> AP{"approval<br/>required?"}
  AP -- "not approved" --> R2["reject:<br/>AGENT_PENDING_APPROVAL"]
  AP -- ok --> INJ
  T -- "sql-execute / sql-transaction" --> DS{"direct_sql?"}
  DS -- false --> R3["reject:<br/>AGENT_DIRECT_SQL_DISABLED"]
  DS -- true --> INJ
  T -- "schema" --> INJ
  INJ["inject local connection<br/>+ blocked operations, tables, masks<br/>+ min(timeout)"] --> RUN["runtime child"]
  RUN --> LOG["local log line"] --> RES["POST result"]
  R1 --> RES
  R2 --> RES
  R3 --> RES
```

**Connections are always local.**
- Datasources in a job never carry credentials. The agent looks up each datasource id in `agent.yaml` and uses that connection.
- A datasource that isn't in `agent.yaml` runs without a connection, and any query to it fails.
- Datasources served by Blokay's cloud arrive marked as unavailable, so their credentials never travel to your network either.

## Rules enforcement

| Rule | Blocks and monitors | Direct SQL (editor, assistant, MCP) |
|---|---|---|
| `allow.operations` | Each statement is classified (SELECT, INSERT, UPDATE, DELETE, DDL…) before reaching the database | Same |
| `allow.blocked_tables` | Rejected if the query names the table (comments and string literals ignored) | `EXPLAIN` lists the tables actually used; rejected if one is blocked |
| `mask` | Result columns with that name are masked when the query names the table | `EXPLAIN` + projection analysis; masked or rejected if it can't be proven safe |
| `max_rows` | | Result truncated, marked `truncated` |
| `timeout_seconds` | Execution timeout = min(Blokay's, yours) | The query is cancelled in the database |

## High availability

Install two or more agents with the same `connections`. Blokay hands each job to one of the agents that are online (round-robin), so if one goes down the others keep serving. Monitors are scheduled by Blokay and dispatched like any other job, so each run goes to only one agent.

## What the agent keeps on disk

| Path | Contents | Mode |
|---|---|---|
| `/etc/blokay-agent/agent.yaml` | Connections (no passwords) and rules | `640 root:blokay-agent` |
| `/etc/blokay-agent/agent.env` | Database passwords | `640 root:blokay-agent` |
| `/var/lib/blokay-agent/identity.json` | Agent id, private key, pinned Blokay key | `600 blokay-agent` |
| `/var/lib/blokay-agent/store/` | Copy of each block and monitor version, approvals | `750 blokay-agent` |
| `/var/lib/blokay-agent/tmp/` | Block logs (last lines per block) | `blokay-agent` |
| `/var/log/blokay-agent/executions.log` | One JSON line per execution | `640 blokay-agent` |
