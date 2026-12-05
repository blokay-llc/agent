import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Backoff } from "../../src/agent/backoff.ts";
import { BlokayClient } from "../../src/agent/client.ts";
import { parseConfig } from "../../src/agent/config.ts";
import { generateKeys, jobSigningInput, Signer } from "../../src/agent/identity.ts";
import { JobRunner, type Runtime } from "../../src/agent/jobs.ts";
import { AgentLoop, FatalError, newer } from "../../src/agent/loop.ts";
import { LocalStore } from "../../src/agent/store.ts";

const blokay = generateKeyPairSync("ed25519");
const blokayPublic = blokay.publicKey.export({ format: "der", type: "spki" }).toString("base64");
const agentKeys = generateKeys();
const signJob = (id: string, op: string, payload: string, issuedAt = Date.now(), agentId = "agent-1") =>
  sign(null, Buffer.from(jobSigningInput(agentId, id, op, issuedAt, payload)), blokay.privateKey).toString("base64");
/** Trabajo firmado por "Blokay" para agent-1. */
const job = (id: string, op: string, payload: string, opts: { issuedAt?: number; agentId?: string; signedPayload?: string } = {}) => {
  const issuedAt = opts.issuedAt ?? Date.now();
  return { id, op, issuedAt, payload, signature: signJob(id, op, opts.signedPayload ?? payload, issuedAt, opts.agentId) };
};

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const fakeRuntime = (): Runtime & { calls: any[] } => {
  const calls: any[] = [];
  return {
    calls,
    execute: async (_b, _m, params) => (calls.push(["execute", params]), { response: { ok: 1 }, text: "", stats: { rowsSelected: 1 } }),
    executeSql: async (_b, _m, params) => (calls.push(["sql", params]), { type: "table", content: { data: [[1]], header: ["a"] } }),
    executeTransaction: async (_b, _m, params) => (calls.push(["tx", params]), { type: "transaction", content: { affected: [1] } }),
    cancelSql: async () => ({ cancelled: true }),
    progressSql: async () => ({ done: 0 }),
    testConnection: async (_b, _m, params) => (calls.push(["schema", params]), { tables: [] }),
    blockLogs: async () => [],
  };
};

function setup(script: (url: string, body: any, n: number) => Response | Promise<Response>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-loop-"));
  const config = parseConfig("connections:\n  - datasource: 7\n    database: postgres://ro@db/app\n", { BLOKAY_DS_7_PASSWORD: "pw" });
  const signer = new Signer({ privateKey: agentKeys.privateKey, signingPublicKey: blokayPublic, agentId: "agent-1" });
  const requests: { url: string; body: any; headers: Record<string, string> }[] = [];
  let n = 0;
  const fetchImpl = (async (url: string, init: any) => {
    // Como la red real: cede el turno (si no, un bucle de promesas resueltas no deja correr los timers).
    await new Promise((r) => setImmediate(r));
    const body = JSON.parse(init.body);
    requests.push({ url, body, headers: init.headers });
    return script(url, body, n++);
  }) as unknown as typeof fetch;
  const client = new BlokayClient("https://blokay.test", "0.1.0", signer, "agent-1", fetchImpl);
  const runtime = fakeRuntime();
  const store = new LocalStore(path.join(dir, "store"));
  const loop = new AgentLoop({
    client,
    signer,
    runner: new JobRunner(config, runtime, store),
    store,
    config: () => config,
    version: "0.1.0",
    pinnedSigningKey: blokayPublic,
    backoff: new Backoff(1, 5),
    minPollMs: 0,
  });
  return { loop, requests, runtime };
}

const helloOk = () => json(200, { accepted: [7], rejected: [], latestVersion: "0.1.0", signingPublicKey: blokayPublic });

test("loop: keeps retrying while Blokay is down (network errors and 5xx) and says hello again on reconnect", async () => {
  let polls = 0;
  const { loop, requests } = setup((url, _body, n) => {
    if (n < 3) throw new TypeError("fetch failed"); // Blokay caído
    if (n < 5) return json(503, {}); // Blokay con fallas
    if (url.endsWith("/hello")) return helloOk();
    polls++;
    if (polls === 2) throw new TypeError("socket hang up"); // se cae a mitad
    if (polls >= 4) loop.stop();
    return json(200, { jobs: [] });
  });
  await loop.run();
  const kinds = requests.map((r) => r.url.split("/").pop());
  // 5 fallos (todos al saludo), saludo OK, poll, poll caído, saludo de nuevo, polls.
  assert.deepEqual(kinds, ["hello", "hello", "hello", "hello", "hello", "hello", "poll", "poll", "hello", "poll", "poll"]);
  assert.equal(loop.state.connected, true);
  assert.equal(loop.state.failures, 0);
});

test("loop: every request is signed by the agent", async () => {
  const { loop, requests } = setup((url) => {
    if (url.endsWith("/hello")) return helloOk();
    loop.stop();
    return json(200, { jobs: [] });
  });
  await loop.run();
  for (const r of requests) {
    assert.equal(r.headers["x-blokay-agent"], "agent-1");
    assert.match(r.headers["x-blokay-signature"], /^[A-Za-z0-9+/]+=*$/);
  }
  assert.deepEqual(requests[0].body.datasources, [{ id: 7, engine: "postgresql", sandbox: false }]);
});

test("loop: stops for good when the agent is revoked", async () => {
  const { loop } = setup(() => json(403, { error: "revoked" }));
  await assert.rejects(loop.run(), FatalError);
});

test("loop: clock skew is not fatal; it keeps retrying", async () => {
  const { loop } = setup((url, _b, n) => {
    if (n < 2) return json(401, { error: "clockSkew" });
    if (url.endsWith("/hello")) return helloOk();
    loop.stop();
    return json(200, { jobs: [] });
  });
  await loop.run();
  assert.equal(loop.state.connected, true);
});

test("loop: runs signed jobs with the local connection and delivers the result, retrying if Blokay fails", async () => {
  const payload = JSON.stringify({ businessId: 1, datasource: { id: 7, name: "app", config: { database: null } }, sql: "select 1" });
  let resultTries = 0;
  const { loop, requests, runtime } = setup((url, _body, n) => {
    if (url.endsWith("/hello")) return helloOk();
    if (url.endsWith("/result")) {
      resultTries++;
      if (resultTries === 1) return json(502, {});
      loop.stop();
      return json(200, { accepted: true });
    }
    return json(200, { jobs: n === 1 ? [job("j1", "sql-execute", payload)] : [] });
  });
  await loop.run();
  const [kind, params] = runtime.calls[0];
  assert.equal(kind, "sql");
  assert.equal(params.datasource.config.database.password, "pw");
  assert.equal(params.datasource.config.database.host, "db");
  assert.deepEqual(params.datasource.blockedOperations, ["insert", "update", "delete", "ddl"]);
  const results = requests.filter((r) => r.url.endsWith("/result"));
  assert.equal(results.length, 2);
  assert.equal(results[1].body.jobId, "j1");
  assert.equal(results[1].body.result.type, "table");
});

test("loop: a job with a bad signature is rejected and never runs", async () => {
  const payload = JSON.stringify({ businessId: 1, datasource: { id: 7 }, sql: "drop table x" });
  const { loop, requests, runtime } = setup((url, _b, n) => {
    if (url.endsWith("/hello")) return helloOk();
    if (url.endsWith("/result")) {
      loop.stop();
      return json(200, { accepted: true });
    }
    return json(200, { jobs: n === 1 ? [job("j2", "sql-execute", payload, { signedPayload: "{}" })] : [] });
  });
  await loop.run();
  assert.equal(runtime.calls.length, 0);
  assert.equal(requests.find((r) => r.url.endsWith("/result"))!.body.result.content.name, "AGENT_BAD_SIGNATURE");
});

for (const [name, make, code] of [
  ["for another agent", (p: string) => [job("j3", "sql-execute", p, { agentId: "agent-2" })], "AGENT_BAD_SIGNATURE"],
  ["expired", (p: string) => [job("j4", "sql-execute", p, { issuedAt: Date.now() - 11 * 60_000 })], "AGENT_JOB_EXPIRED"],
  ["replayed", (p: string) => { const j = job("j5", "sql-execute", p); return [j, { ...j }]; }, "AGENT_JOB_REPLAYED"],
] as const) {
  test(`loop: a job ${name} is rejected and never runs`, async () => {
    const payload = JSON.stringify({ businessId: 1, datasource: { id: 7 }, sql: "select 1" });
    const results: any[] = [];
    const { loop, runtime } = setup((url, body, n) => {
      if (url.endsWith("/hello")) return helloOk();
      if (url.endsWith("/result")) {
        results.push(body.result);
        if (results.some((r) => r?.content?.name === code)) loop.stop();
        return json(200, { accepted: true });
      }
      return json(200, { jobs: n === 1 ? make(payload) : [] });
    });
    await loop.run();
    assert.equal(runtime.calls.length, name === "replayed" ? 1 : 0);
    assert.ok(results.some((r) => r?.content?.name === code));
  });
}

test("loop: a malformed signed payload does not crash the agent", async () => {
  const payload = JSON.stringify({ statements: "x" });
  let delivered: any = null;
  const { loop } = setup((url, body, n) => {
    if (url.endsWith("/hello")) return helloOk();
    if (url.endsWith("/result")) {
      delivered = body.result;
      loop.stop();
      return json(200, { accepted: true });
    }
    return json(200, { jobs: n === 1 ? [job("j6", "sql-transaction", payload), null] : [] });
  });
  await loop.run();
  assert.ok(delivered);
});

test("loop: an empty poll that returns instantly is spaced out (Blokay is not hammered)", async () => {
  const { loop, requests } = setup((url) => (url.endsWith("/hello") ? helloOk() : json(200, { jobs: [] })));
  (loop as any).deps.minPollMs = 200;
  const stopAt = Date.now() + 500;
  const timer = setInterval(() => Date.now() > stopAt && loop.stop(), 10);
  await loop.run();
  clearInterval(timer);
  const polls = requests.filter((r) => r.url.endsWith("/poll")).length;
  assert.ok(polls >= 2 && polls <= 4, `polls=${polls}`);
});

test("backoff: grows exponentially up to the cap and resets", () => {
  const b = new Backoff(2000, 30000, () => 0.5);
  assert.deepEqual([b.next(), b.next(), b.next(), b.next(), b.next(), b.next()], [2000, 4000, 8000, 16000, 30000, 30000]);
  b.reset();
  assert.equal(b.next(), 2000);
});

test("newer: semver comparison", () => {
  assert.equal(newer("v0.2.0", "0.1.9"), true);
  assert.equal(newer("0.1.0", "0.1.0"), false);
  assert.equal(newer("1.0.0", "1.0.1"), false);
});
