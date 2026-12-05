import { test } from "node:test";
import assert from "node:assert/strict";
import { assertMasked, maskResult, maskValue, mysqlProjection, pgProjection } from "../../src/runtime/worker/mask.ts";
import { qualifiedColumns, planColumns } from "../../src/runtime/worker/guard.ts";

const masked = { users: ["email"] };
const mysql = (expanded: string, tables = ["users"]) => ({
  tables,
  writes: false,
  columns: qualifiedColumns(expanded),
  ...mysqlProjection(expanded),
});

test("MySQL: seleccionar tal cual se enmascara por posición", () => {
  const exp =
    "/* select#1 */ select `app`.`u`.`id` AS `id`,`app`.`u`.`email` AS `email` from `app`.`users` `u` where (`app`.`u`.`id` > 3)";
  assert.deepEqual(assertMasked(mysql(exp), masked), [false, true]);
});

test("MySQL: filtrar, ordenar o transformar la columna enmascarada se rechaza", () => {
  for (const exp of [
    "/* select#1 */ select `app`.`u`.`id` AS `id` from `app`.`users` `u` where (`app`.`u`.`email` like 'a%')",
    "/* select#1 */ select `app`.`u`.`email` AS `email` from `app`.`users` `u` order by `app`.`u`.`email`",
    "/* select#1 */ select lower(`app`.`u`.`email`) AS `e` from `app`.`users` `u`",
    "/* select#1 */ select `x`.`email` AS `email` from (/* select#2 */ select `app`.`u`.`email` AS `email` from `app`.`users` `u`) `x`",
  ]) {
    assert.throws(() => assertMasked(mysql(exp), masked), { name: "RESTRICTED_COLUMN" }, exp);
  }
});

test("MySQL: sin la columna enmascarada no aplica", () => {
  const exp = "/* select#1 */ select `app`.`u`.`id` AS `id` from `app`.`users` `u`";
  assert.equal(assertMasked(mysql(exp), masked), null);
  assert.equal(assertMasked(mysql(exp), {}), null);
});

const pgPlan = (root: Record<string, unknown>) => [{ Plan: root }];
const pg = (plan: unknown) => ({ tables: ["users"], writes: false, columns: planColumns(plan), ...pgProjection(plan) });

test("Postgres: proyección directa vs. usos indirectos", () => {
  const ok = pgPlan({
    "Node Type": "Seq Scan",
    "Relation Name": "users",
    Alias: "u",
    Output: ["u.id", "u.email"],
    Filter: "(u.id > 3)",
  });
  assert.deepEqual(assertMasked(pg(ok), masked), [false, true]);

  const filtered = pgPlan({
    "Node Type": "Seq Scan",
    "Relation Name": "users",
    Alias: "u",
    Output: ["u.id"],
    Filter: "((u.email)::text ~~ 'a%'::text)",
  });
  assert.throws(() => assertMasked(pg(filtered), masked), { name: "RESTRICTED_COLUMN" });

  const viaSubquery = pgPlan({
    "Node Type": "Subquery Scan",
    Alias: "sub",
    Output: ["sub.email"],
    Plans: [{ "Node Type": "Seq Scan", "Relation Name": "users", Alias: "u", Output: ["u.email"] }],
  });
  assert.throws(() => assertMasked(pg(viaSubquery), masked), { name: "RESTRICTED_COLUMN" });
});

test("maskValue y maskResult", () => {
  assert.equal(maskValue("jane@example.com"), "j***@example.com");
  assert.equal(maskValue("3001234567"), "3*******67");
  assert.equal(maskValue("abc"), "****");
  assert.equal(maskValue(null), null);
  const res = { type: "table", content: { header: ["id", "email"], data: [[1, "ana@x.co"]] } };
  assert.deepEqual(maskResult(res, [false, true]).content.data, [[1, "a***@x.co"]]);
  // Nombres repetidos colapsados por el driver: no se sabe qué tapar.
  const collapsed = { type: "table", content: { header: ["email"], data: [["ana@x.co"]] } };
  assert.throws(() => maskResult(collapsed, [false, true]), { name: "RESTRICTED_COLUMN" });
});
