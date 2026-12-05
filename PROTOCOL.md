# Protocol (v1)

The agent always calls Blokay over HTTPS. Blokay never connects to the agent. All bodies are JSON.

## Registration

`POST /v1/agent/register` (unsigned)

```json
{ "token": "bkit_…", "publicKey": "<Ed25519 SPKI DER, base64>", "name": "srv-1", "hostname": "srv-1", "version": "0.1.0", "platform": "linux-x64" }
```

→ `{ "agentId": "<uuid>", "workspaceId": 12, "datasourceId": 34, "signingPublicKey": "<Blokay Ed25519 SPKI DER, base64>" }`

The token is single use and expires after 1 hour. The agent stores its private key and pins `signingPublicKey`. A
different key announced later is never accepted from the network.

## Signed requests

Every later request carries three headers:

```
X-Blokay-Agent: <agentId>
X-Blokay-Timestamp: <unix ms>
X-Blokay-Signature: base64(Ed25519(private key, "POST\n<path>\n<timestamp>\n<sha256 hex of body>"))
```

Blokay rejects a request with one of these errors:

| Status | Error | Meaning |
|---|---|---|
| 401 | `unsigned` | The signature headers are missing |
| 401 | `clockSkew` | The timestamp differs from Blokay's clock by more than 5 min |
| 401 | `unknownAgent` | Blokay does not know this agent |
| 401 | `badSignature` | The signature does not verify |
| 403 | `revoked` | The agent was revoked in Blokay |

## Hello

`POST /v1/agent/hello`

```json
{
  "version": "0.1.0", "hostname": "srv-1", "platform": "linux-x64", "protocol": 2,
  "datasources": [{ "id": 34, "engine": "postgresql", "sandbox": false }],
  "inventory": { "blocks": 3, "monitors": 1, "pending": 0, "approveNewVersions": false, "directSql": true }
}
```

→ `{ "accepted": [34], "rejected": [{ "id": 99, "reason": "notAgent" | "notFound" }], "latestVersion": "0.2.0", "signingPublicKey": "…" }`

The agent sends a hello at three moments:
- when it starts;
- after every reconnection;
- after `systemctl reload`, and every 10 minutes.

Blokay accepts only datasources of the agent's workspace whose connection type is *agent*.

## Poll

`POST /v1/agent/poll` `{}` → `{ "jobs": [ { "id", "op", "issuedAt", "payload", "signature" } ] }`

Blokay holds the request for up to 25 s while there is no work. The agent polls again right away. If an empty answer
comes back in under 1 s, the agent spaces out its next poll. An agent counts as online while it has polled within the
last 60 s.

Network errors, timeouts, 5xx, 408, 429 and `clockSkew` are retried forever with backoff: 2 s, 4 s, 8 s… up to 30 s,
with ±20% jitter. The backoff resets on the first successful poll. The agent stops only on `revoked`, `unknownAgent` or
`badSignature`, and exits with code 78.

## Jobs

`payload` is the exact JSON string that Blokay signed, and `signature` is computed as follows:

```
base64(Ed25519(Blokay key, "blokay-job-v2\n<agent id>\n<id>\n<op>\n<issuedAt>\n<payload>"))
```

`issuedAt` is the time Blokay created the job, in Unix milliseconds. Before parsing the payload, the agent rejects a job when:
- the signature doesn't verify, or the job was signed for another agent (`AGENT_BAD_SIGNATURE`);
- `issuedAt` is more than 10 minutes old or more than 2 minutes in the future (`AGENT_JOB_EXPIRED`);
- it already received a job with the same id (`AGENT_JOB_REPLAYED`).

A captured job therefore cannot be replayed later, nor sent to a different agent.

| op | payload (main fields) | result |
|---|---|---|
| `execute` | `businessId, block{id,key,executable}, datasources[], utils{}, form, session, ipAddress, timeout, memoryLimit` | `{ response, text, stats, queries }` |
| `monitor` | `businessId, monitor{id,name,executable}, datasources[], utils{}, timeout` | same as `execute` |
| `sql-execute` | `businessId, datasource, sql, queryId?, guard?` | `{ type: "table", content: { header, data, truncated? } }` |
| `sql-transaction` | `businessId, datasource, statements[], expected?, guard?` | `{ type: "transaction", content: { affected } }` |
| `sql-cancel` / `sql-progress` | `businessId, queryId` | `{ cancelled }` / `{ done }` |
| `schema` | `businessId, datasource` | database structure |
| `block-logs` | `businessId, blockId` | log lines |

Datasources in a payload never carry credentials (`config.database` is `null` or only the engine). The agent fills in
each connection from `agent.yaml` by datasource id, and adds its local rules. A datasource that is not in `agent.yaml`
runs without a connection, so the block fails only if it uses that datasource. Errors come back as
`{ type: "exception", content: { name, message } }`.

The agent can also reject a job on its own:

| Error | Meaning |
|---|---|
| `AGENT_BAD_SIGNATURE` | The job's signature does not verify |
| `AGENT_DIRECT_SQL_DISABLED` | `allow.direct_sql` is `false` for that datasource |
| `AGENT_PENDING_APPROVAL` | The version waits for `blokay-agent approve` |
| `AGENT_BLOCKED_TABLE` | The SQL uses a table in `allow.blocked_tables` |
| `BLOCKED_OPERATION` | The SQL uses an operation outside `allow.operations` |
| `FETCH_NOT_ALLOWED` | Block code called a host outside `allow.fetch` |
| `AGENT_UNKNOWN_OP` | This agent version does not know the operation |

## Result

`POST /v1/agent/result` `{ "jobId", "result" }` → `{ "accepted": true }`

If delivery fails with a network error or 5xx, the agent retries for up to 5 minutes. The body limit is 50 MB. A larger
result is replaced by `AGENT_RESULT_TOO_LARGE`.
