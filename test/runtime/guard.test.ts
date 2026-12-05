import { test } from "node:test";
import assert from "node:assert/strict";
import { assertAllowed, planColumns, qualifiedColumns, sessionSetInspection } from "../../src/runtime/worker/guard.ts";

test("qualifiedColumns: resuelve alias y SELECT * expandido (MySQL)", () => {
  const expanded =
    "/* select#1 */ select `app`.`u`.`id` AS `id`,`app`.`u`.`secret` AS `secret`,`app`.`orders`.`total` AS `total` " +
    "from `app`.`users` `u` join `app`.`orders` where ((`app`.`orders`.`userId` = `app`.`u`.`id`) and (`app`.`u`.`email` = 'a.b'))";
  assert.deepEqual(qualifiedColumns(expanded), [
    { table: "users", column: "id" },
    { table: "users", column: "secret" },
    { table: "orders", column: "total" },
    { table: "orders", column: "userId" },
    { table: "users", column: "id" },
    { table: "users", column: "email" },
  ]);
});

test("planColumns: alias, fila completa y literales (Postgres)", () => {
  const plan = [
    {
      Plan: {
        "Node Type": "Hash Join",
        Output: ["u.id", "o.total", "row_to_json(u.*)"],
        "Hash Cond": "(o.user_id = u.id)",
        Plans: [
          { "Node Type": "Seq Scan", "Relation Name": "orders", Alias: "o", Output: ["o.total", "o.user_id"] },
          {
            "Node Type": "Seq Scan",
            "Relation Name": "users",
            Alias: "u",
            Output: ["u.id"],
            Filter: "((u.\"Secret\")::text = 'x.y'::text)",
          },
        ],
      },
    },
  ];
  const cols = planColumns(plan).map((c) => `${c.table}.${c.column}`);
  assert.ok(cols.includes("users.*"));
  assert.ok(cols.includes("users.Secret"));
  assert.ok(cols.includes("orders.user_id"));
  assert.ok(!cols.some((c) => c.includes("x")));
});

test("assertAllowed con columnas restringidas", () => {
  const base = { tables: ["users"], writes: false };
  const restricted = { users: ["secret"] };
  assert.doesNotThrow(() => assertAllowed({ ...base, columns: [{ table: "users", column: "id" }] }, [], restricted));
  assert.throws(
    () => assertAllowed({ ...base, columns: [{ table: "USERS", column: "Secret" }] }, [], restricted),
    { name: "RESTRICTED_COLUMN", key: "USERS.Secret" }
  );
  assert.throws(() => assertAllowed({ ...base, columns: [{ table: "users", column: "*" }] }, [], restricted), {
    name: "RESTRICTED_COLUMN",
  });
  // Sin poder resolver columnas de una tabla con restricciones: se rechaza.
  assert.throws(() => assertAllowed({ ...base, columns: null }, [], restricted), { name: "UNSUPPORTED_STATEMENT" });
  // Otra tabla: no aplica.
  assert.doesNotThrow(() => assertAllowed({ tables: ["orders"], writes: false, columns: null }, [], restricted));
  // COUNT(*): no usa columnas.
  assert.doesNotThrow(() => assertAllowed({ ...base, columns: [] }, [], restricted));
});

test("ddlInspection: DDL sin EXPLAIN (tablas del texto, siempre escribe)", async () => {
  const { ddlInspection } = await import("../../src/runtime/worker/guard.ts");
  assert.equal(ddlInspection("SELECT 1"), null);
  assert.deepEqual(
    ddlInspection("CREATE TABLE app_store_access (\n  id INT AUTO_INCREMENT PRIMARY KEY,\n  UNIQUE KEY uq (businessId)\n)"),
    { tables: ["app_store_access"], writes: true, columns: [] }
  );
  assert.deepEqual(ddlInspection("ALTER TABLE `app`.`users` ADD COLUMN x INT"), {
    tables: ["users"],
    writes: true,
    columns: null,
  });
  assert.deepEqual(ddlInspection("DROP TABLE IF EXISTS a, `b`")?.tables, ["a", "b"]);
  assert.deepEqual(ddlInspection("TRUNCATE TABLE users")?.tables, ["users"]);
  assert.deepEqual(ddlInspection("RENAME TABLE a TO b, c TO d")?.tables, ["a", "b", "c", "d"]);
  assert.deepEqual(ddlInspection("CREATE UNIQUE INDEX ix ON users (email)")?.tables, ["users"]);
  assert.deepEqual(ddlInspection("DROP INDEX ix ON users")?.tables, ["users"]);
  assert.throws(() => ddlInspection("CREATE TABLE t AS SELECT * FROM users"), /UNSUPPORTED|another table/);
  assert.throws(() => ddlInspection("CREATE TABLE t LIKE users"), /another table/);
  assert.throws(() => ddlInspection("CREATE VIEW v AS SELECT * FROM users"), /not supported/);
  // Otra sentencia escondida detrás del DDL (batch de SQL Server o `;`).
  assert.throws(() => ddlInspection("CREATE INDEX ix ON t(c) SELECT * FROM salaries"), /not supported/);
  assert.throws(() => ddlInspection("DROP TABLE t; DELETE FROM salaries"), /not supported/);
  // Solo lectura: rechazado como escritura; con escritura: la tabla restringida sigue bloqueada.
  assert.throws(() => assertAllowed(ddlInspection("CREATE TABLE t (id INT)")!, []), /Only read/);
  assert.throws(() => assertAllowed(ddlInspection("DROP TABLE users")!, ["users"], {}, false), /restricted/);
  assert.throws(
    () => assertAllowed(ddlInspection("ALTER TABLE users DROP COLUMN secret")!, [], { users: ["secret"] }, false),
    /columns/
  );
  assert.doesNotThrow(() => assertAllowed(ddlInspection("CREATE TABLE t (id INT)")!, [], {}, false));
});

test("sessionSetInspection: SET de sesion no lee ni escribe; GLOBAL escribe; con SELECT no se resuelve", () => {
  assert.deepEqual(sessionSetInspection("SET NAMES utf8mb4"), { tables: [], writes: false, columns: [], projection: [], indirect: [] });
  // Con NO_BACKSLASH_ESCAPES, `\'` cierra el texto y lo que sigue es otra sentencia: no se resuelve por texto.
  assert.equal(sessionSetInspection("SET @x = 'a\\'; SELECT * FROM salaries; -- '"), null);
  assert.equal(sessionSetInspection("SET @x = 'select'")?.writes, false);
  assert.equal(sessionSetInspection("SET GLOBAL max_connections = 10")?.writes, true);
  assert.equal(sessionSetInspection("SET @x = (SELECT secret FROM users LIMIT 1)"), null);
  assert.equal(sessionSetInspection("SELECT 1"), null);
});
