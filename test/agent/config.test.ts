import { test } from "node:test";
import assert from "node:assert/strict";
import { ConfigError, parseConfig, parseDatabaseUrl, loadEnvFile } from "../../src/agent/config.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const yaml = `
name: srv-prod-01
defaults:
  allow:
    operations: [select]
    direct_sql: true
    fetch: [api.proveedor.com, "*.interno.com"]
  approve_new_versions: true
  limits:
    max_rows: 1000
    timeout_seconds: 30
connections:
  - datasource: 12
    database: postgres://ro_user@10.0.0.5/app
    allow:
      blocked_tables: [payroll]
    mask:
      - users.document
    sandbox:
      database: postgres://ro_user@10.0.0.6/app_test
  - datasource: 15
    database: mysql://reports@10.0.0.9:3307/legacy
    password_env: LEGACY_PW
    allow:
      direct_sql: false
      operations: [select, insert]
    limits:
      max_rows: 10
log:
  file: /var/log/blokay-agent/executions.log
`;

test("parseConfig: defaults, overrides per connection and passwords from the environment", () => {
  const config = parseConfig(yaml, { BLOKAY_DS_12_PASSWORD: "s3cret", BLOKAY_DS_12_SANDBOX_PASSWORD: "t", LEGACY_PW: "x" });
  assert.equal(config.name, "srv-prod-01");
  assert.equal(config.approveNewVersions, true);
  assert.deepEqual(config.fetch, ["api.proveedor.com", "*.interno.com"]);
  assert.equal(config.logFile, "/var/log/blokay-agent/executions.log");
  assert.equal(config.warnings.length, 0);
  const [pg, my] = config.connections;
  assert.deepEqual(pg.database, { dialect: "postgresql", host: "10.0.0.5", port: 5432, username: "ro_user", password: "s3cret", database: "app" });
  assert.equal(pg.sandbox?.database, "app_test");
  assert.deepEqual(pg.rules, { operations: ["select"], blockedTables: ["payroll"], mask: { users: ["document"] }, directSql: true, maxRows: 1000, timeoutSeconds: 30 });
  assert.equal(my.database.port, 3307);
  assert.equal(my.database.password, "x");
  assert.deepEqual(my.rules.operations, ["select", "insert"]);
  assert.equal(my.rules.directSql, false);
  assert.equal(my.rules.maxRows, 10);
});

test("parseConfig: a connection without its password variable is skipped with a warning", () => {
  const config = parseConfig(yaml, { LEGACY_PW: "x" });
  assert.deepEqual(config.connections.map((c) => c.datasource), [15]);
  assert.match(config.warnings[0], /BLOKAY_DS_12_PASSWORD/);
});

test("parseConfig: safe defaults (select only, public internet fetch)", () => {
  const config = parseConfig("connections:\n  - datasource: 3\n    database: mysql://u@db/x\n", { BLOKAY_DS_3_PASSWORD: "" });
  assert.deepEqual(config.connections[0].rules.operations, ["select"]);
  assert.equal(config.fetch, null);
  assert.equal(config.approveNewVersions, false);
  assert.equal(config.server, "https://app.blokay.com");
});

test("parseConfig: rejects mistakes with a clear message", () => {
  const bad = (text: string, pattern: RegExp) => assert.throws(() => parseConfig(text, {}), (e: any) => e instanceof ConfigError && pattern.test(e.message));
  bad("connections:\n  - datasource: ds_abc\n    database: mysql://u@h/x\n", /numeric datasource id/);
  bad("connections:\n  - datasource: 1\n    database: mysql://u:pw@h/x\n", /do not put the password/);
  bad("connections:\n  - datasource: 1\n    database: mongo://u@h/x\n", /unsupported engine/);
  bad("defaults:\n  allow:\n    operations: [drop]\n", /not one of/);
  bad("connections:\n  - datasource: 1\n    database: mysql://u@h/x\n  - datasource: 1\n    database: mysql://u@h/y\n", /twice/);
  bad("connections:\n  - datasource: 1\n    database: mysql://u@h/x\n    mask: [document]\n", /table.column/);
  bad(": : :", /YAML|mapping/);
});

test("parseDatabaseUrl: engines and escaped user/database", () => {
  assert.equal(parseDatabaseUrl("sqlserver://sa@db/main", "", "x").dialect, "mssql");
  assert.equal(parseDatabaseUrl("sqlserver://sa@db/main", "", "x").port, 1433);
  assert.equal(parseDatabaseUrl("oracle://u@db:1522/ORCL", "", "x").port, 1522);
  assert.equal(parseDatabaseUrl("postgresql://my%40user@db/my%20db", "", "x").username, "my@user");
  assert.equal(parseDatabaseUrl("postgresql://u@db/my%20db", "", "x").database, "my db");
});

test("loadEnvFile: reads KEY=value without overriding the environment", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agent-")), "agent.env");
  fs.writeFileSync(file, "# comment\nBLOKAY_DS_1_PASSWORD='p w'\nOTHER=1\n");
  const env: NodeJS.ProcessEnv = { OTHER: "keep" };
  loadEnvFile(file, env);
  assert.equal(env.BLOKAY_DS_1_PASSWORD, "p w");
  assert.equal(env.OTHER, "keep");
});
