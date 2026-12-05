import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseConfig } from "../../src/agent/config.ts";
import { JobRunner, summarize, type Runtime } from "../../src/agent/jobs.ts";
import { LocalStore } from "../../src/agent/store.ts";
import { assertAgentTables, assertInspection, assertSqlText, inlineForInspection, maskRows } from "../../src/runtime/worker/agent-rules.ts";

const yaml = (extra = "") => `
${extra}
defaults:
  limits:
    timeout_seconds: 20
connections:
  - datasource: 7
    database: postgres://ro@db/app
    allow:
      blocked_tables: [payroll]
    mask: [users.document]
    sandbox:
      database: postgres://ro@db/app_test
  - datasource: 8
    database: mysql://ro@db2/legacy
    allow:
      direct_sql: false
`;
const env = { BLOKAY_DS_7_PASSWORD: "pw7", BLOKAY_DS_7_SANDBOX_PASSWORD: "sb7", BLOKAY_DS_8_PASSWORD: "pw8" };

function setup(extra = "") {
  const calls: [string, any][] = [];
  const runtime: Runtime = {
    execute: async (_b, _m, p) => (calls.push(["execute", p]), { response: 1, text: "1", stats: {} }),
    executeSql: async (_b, _m, p) => (calls.push(["sql", p]), { type: "table", content: { data: [], header: [] } }),
    executeTransaction: async (_b, _m, p) => (calls.push(["tx", p]), { type: "transaction", content: { affected: [] } }),
    cancelSql: async () => ({ cancelled: true }),
    progressSql: async () => ({ done: null }),
    testConnection: async (_b, _m, p) => (calls.push(["schema", p]), {}),
    blockLogs: async () => [],
  };
  const store = new LocalStore(fs.mkdtempSync(path.join(os.tmpdir(), "agent-jobs-")));
  return { runner: new JobRunner(parseConfig(yaml(extra), env), runtime, store), calls, store };
}

const block = { id: 55, key: "ventas", executable: "const r = await query('select 1'); return r;" };

test("execute: injects local connections; other datasources run without a connection", async () => {
  const { runner, calls } = setup();
  await runner.run("execute", {
    businessId: 1,
    block,
    utils: {},
    timeout: 300,
    datasources: [
      { id: 7, name: "app", config: { database: null } },
      { id: 7, name: "app", environment: "sandbox", config: { database: null } },
      { id: 99, name: "other", config: { database: null } },
      { id: 3, name: "cloud", config: { database: null }, unavailable: "Datasource \"cloud\" is not served by your agent" },
    ],
  });
  const [, p] = calls[0];
  assert.equal(p.datasources[0].config.database.password, "pw7");
  assert.deepEqual(p.datasources[0].agentRules, { restrictedTables: ["payroll"], maskedColumns: { users: ["document"] } });
  assert.equal(p.datasources[1].config.database.password, "sb7");
  assert.equal(p.datasources[2].config.database, null);
  assert.match(p.datasources[2].unavailable, /not configured in this agent/);
  assert.match(p.datasources[3].unavailable, /not served by your agent/);
  // El timeout de agent.yaml gana si es menor.
  assert.equal(p.timeout, 20);
});

test("sql-execute: the guard adds blocked tables and masks; direct_sql false is rejected", async () => {
  const { runner, calls } = setup();
  await runner.run("sql-execute", { businessId: 1, datasource: { id: 7 }, sql: "select * from users", queryId: "q1" });
  const [, p] = calls[0];
  assert.deepEqual(p.guard.restrictedTables, ["payroll"]);
  assert.deepEqual(p.guard.maskedColumns, { users: ["document"] });
  assert.equal(p.guard.readOnly, false);
  assert.equal(p.maxRows, 50000);

  await runner.run("sql-execute", { businessId: 1, datasource: { id: 7 }, sql: "select 1", guard: { restrictedTables: ["x"], readOnly: true } });
  assert.deepEqual(calls[1][1].guard.restrictedTables, ["x", "payroll"]);
  assert.equal(calls[1][1].guard.readOnly, true);

  const rejected: any = await runner.run("sql-execute", { businessId: 1, datasource: { id: 8 }, sql: "select 1" });
  assert.equal(rejected.content.name, "AGENT_DIRECT_SQL_DISABLED");
  const tx: any = await runner.run("sql-transaction", { businessId: 1, datasource: { id: 8 }, statements: ["update t set a=1"] });
  assert.equal(tx.content.name, "AGENT_DIRECT_SQL_DISABLED");
  assert.equal(calls.length, 2);
});

test("schema of a datasource missing from agent.yaml fails without touching the runtime", async () => {
  const { runner, calls } = setup();
  const res: any = await runner.run("schema", { businessId: 1, datasource: { id: 1234 } });
  assert.equal(res.type, "exception");
  assert.equal(calls.length, 0);
});

test("approve_new_versions: a new version waits for local approval and keeps a readable copy", async () => {
  const { runner, calls, store } = setup("approve_new_versions: true");
  const first: any = await runner.run("execute", { businessId: 1, block, utils: {}, datasources: [] });
  assert.equal(first.response.content.name, "AGENT_PENDING_APPROVAL");
  assert.equal(calls.length, 0);
  const [pending] = store.pending();
  assert.equal(pending.id, "55");
  assert.equal(store.counts().blocks, 1);
  store.approve([pending.hash.slice(0, 12)]);
  await runner.run("execute", { businessId: 1, block, utils: {}, datasources: [] });
  assert.equal(calls.length, 1);
  // Otra versión del mismo bloque vuelve a esperar.
  const changed: any = await runner.run("execute", { businessId: 1, block: { ...block, executable: "return 2" }, utils: {}, datasources: [] });
  assert.equal(changed.response.content.name, "AGENT_PENDING_APPROVAL");
});

test("approve: a prefix that matches two pending versions approves nothing", () => {
  const { store } = setup("approve_new_versions: true");
  const entry = (hash: string) => ({ kind: "block" as const, id: "1", name: "x", hash, receivedAt: "now" });
  store.addPending(entry("abcdef012345" + "a".repeat(52)));
  store.addPending(entry("abcdef012345" + "b".repeat(52)));
  assert.throws(() => store.approve(["abcdef012345"]), /more than one/);
  assert.equal(store.approved().size, 0);
  assert.equal(store.approve(["abcdef01"]).length, 0);
  assert.equal(store.approve(["abcdef012345" + "a".repeat(52)]).length, 1);
});

test("unknown operations are answered, not crashed on", async () => {
  const { runner } = setup();
  const res: any = await runner.run("future-op", {});
  assert.equal(res.content.name, "AGENT_UNKNOWN_OP");
});

test("summarize: never includes rows or credentials", () => {
  const entry = summarize("sql-execute", { datasource: { id: 7, config: { database: { password: "pw" } } }, sql: "select 1" }, { type: "table", content: { data: [[1], [2]] } }, 12);
  assert.deepEqual(entry, { op: "sql-execute", ms: 12, datasources: [7], sql: "select 1", status: "ok", rows: 2 });
});

test("agent rules inside blocks: text check is conservative and rejects hidden SQL", () => {
  const rules = { restrictedTables: ["payroll"], maskedColumns: { users: ["document"] } };
  assert.throws(() => assertAgentTables("select * from public.payroll", rules), /blocked/);
  assert.throws(() => assertAgentTables('select * from "payroll" p', rules), /blocked/);
  // Comentarios y literales no esconden nada: se revisa el texto tal cual.
  assert.throws(() => assertAgentTables("SELECT '/*' AS a, s.* FROM payroll s WHERE '*/' = '*/'", rules), /blocked/);
  assert.doesNotThrow(() => assertAgentTables("select payroll_id from orders", rules));
  for (const sql of [
    'select * from U&"p\\0061yroll"',
    "select query_to_xml('select * from pay'||'roll', true, true, '')",
    "select /*!50000 1 */",
    "EXECUTE 'select 1'",
    "exec sp_executesql N'select 1'",
  ]) assert.throws(() => assertAgentTables(sql, rules), /Dynamic SQL/, sql);
});

test("agent rules inside blocks: SQL must be text", () => {
  assert.throws(() => assertSqlText({ text: "DELETE FROM users" }), /must be a string/);
  assert.doesNotThrow(() => assertSqlText("select 1"));
});

test("agent rules inside blocks: EXPLAIN inspection decides tables and masking", () => {
  const rules = { restrictedTables: ["payroll"], maskedColumns: { users: ["document"] } };
  assert.equal(inlineForInspection("select * from t where id = :id and n = :name limit :limit", { id: 3, name: "x", limit: 10 }),
    "select * from t where id = 3 and n = NULL limit 10");
  // Una vista o alias que llega a la tabla bloqueada: EXPLAIN la nombra.
  assert.throws(() => assertInspection({ tables: ["payroll"], writes: false, columns: [] }, rules), /restricted/);
  // Columna enmascarada con alias o función: se rechaza.
  assert.throws(() => assertInspection({ tables: ["users"], writes: false, columns: [{ table: "users", column: "document" }], projection: ["expr"], indirect: [{ table: "users", column: "document" }] }, rules), /masked/);
  // Tal cual: se tapa por posición, aunque tenga alias.
  const positions = assertInspection({ tables: ["users"], writes: false, columns: [{ table: "users", column: "id" }, { table: "users", column: "document" }], projection: [{ table: "users", column: "id" }, { table: "users", column: "document" }], indirect: [] }, rules);
  const rows = maskRows([{ id: 1, d: "1234567890" }], positions) as any[];
  assert.notEqual(rows[0].d, "1234567890");
  assert.equal(rows[0].id, 1);
  assert.equal(assertInspection({ tables: ["orders"], writes: false, columns: [] }, rules), null);
});
