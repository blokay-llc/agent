// pnpm test (ts-node, sin chequeo de tipos)
import { test } from "node:test";
import assert from "node:assert/strict";
import { assertOperations, operationsOf, splitStatements } from "../../src/runtime/worker/operations.ts";

const ops = (sql: string, dialect = "mysql") => [...operationsOf(sql, dialect)].sort();

test("sentencias simples", () => {
  assert.deepEqual(ops("SELECT * FROM users"), ["select"]);
  assert.deepEqual(ops("select 1"), ["select"]);
  assert.deepEqual(ops("SHOW TABLES"), ["select"]);
  assert.deepEqual(ops("DESCRIBE users"), ["select"]);
  assert.deepEqual(ops("INSERT INTO t (a) VALUES (1)"), ["insert"]);
  assert.deepEqual(ops("UPDATE t SET a = 1 WHERE id = 2"), ["update"]);
  assert.deepEqual(ops("DELETE FROM t WHERE id = 1"), ["delete"]);
  assert.deepEqual(ops("ALTER TABLE t ADD COLUMN b INT"), ["ddl"]);
  assert.deepEqual(ops("DROP TABLE t"), ["ddl"]);
  assert.deepEqual(ops("CREATE INDEX i ON t (a)"), ["ddl"]);
  assert.deepEqual(ops("TRUNCATE TABLE t"), ["ddl", "delete"]);
  assert.deepEqual(ops("REPLACE INTO t VALUES (1)"), ["insert"]);
});

test("subconsultas y combinaciones", () => {
  assert.deepEqual(ops("INSERT INTO t SELECT * FROM u"), ["insert", "select"]);
  assert.deepEqual(ops("UPDATE t SET a = (SELECT max(b) FROM u)"), ["select", "update"]);
  assert.deepEqual(ops("INSERT INTO t VALUES (1) ON DUPLICATE KEY UPDATE a = 2"), ["insert", "update"]);
  assert.deepEqual(ops("INSERT INTO t VALUES (1) ON CONFLICT (id) DO UPDATE SET a = 2", "postgresql"), [
    "insert",
    "update",
  ]);
  assert.deepEqual(ops("WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d", "postgresql"), ["delete", "select"]);
  assert.deepEqual(ops("WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x", "postgresql"), ["insert", "select"]);
  assert.deepEqual(ops("(SELECT 1) UNION (SELECT 2)"), ["select"]);
});

test("no confunde funciones, bloqueos ni nombres", () => {
  assert.deepEqual(ops("SELECT REPLACE(name, 'a', 'b'), INSERT(name, 1, 2, 'x') FROM t"), ["select"]);
  assert.deepEqual(ops("SELECT * FROM t FOR UPDATE"), ["select"]);
  assert.deepEqual(ops("SELECT * FROM t FOR NO KEY UPDATE", "postgresql"), ["select"]);
  assert.deepEqual(ops("SELECT a INTO @x FROM t"), ["select"]);
  assert.deepEqual(ops("SELECT updated_at, deleted, `delete`, \"update\" FROM t ORDER BY id DESC"), ["select"]);
  assert.deepEqual(ops("SELECT 'DELETE FROM t; DROP TABLE x' AS s"), ["select"]);
  assert.deepEqual(ops("SELECT 1 -- DELETE FROM t\n"), ["select"]);
  assert.deepEqual(ops("SELECT 1 /* DROP TABLE t */"), ["select"]);
  assert.deepEqual(ops("/* Blokay explorer · user=a */\nSELECT 1;"), ["select"]);
  assert.deepEqual(ops("SELECT $$DELETE FROM t$$", "postgresql"), ["select"]);
  assert.deepEqual(ops("CREATE TABLE t (a INT REFERENCES u ON DELETE CASCADE ON UPDATE CASCADE)", "postgresql"), [
    "ddl",
  ]);
  assert.deepEqual(ops("SET NAMES utf8mb4"), []);
  assert.deepEqual(ops("BEGIN; COMMIT"), []);
});

test("varias sentencias", () => {
  assert.deepEqual(ops("SELECT 1; DELETE FROM t"), ["delete", "select"]);
  assert.deepEqual(ops("SELECT 1; ALTER TABLE t DROP COLUMN a;"), ["ddl", "select"]);
});

test("trucos para esconder escrituras", () => {
  // `/*!` es codigo en MySQL.
  assert.ok(operationsOf("SELECT 1 /*!50000 ; DELETE FROM t */", "mysql").has("delete"));
  // `--1` no es comentario en MySQL.
  assert.ok(operationsOf("SELECT 1--1; DELETE FROM t", "mysql").has("delete"));
  // Con NO_BACKSLASH_ESCAPES `'\'` es un string completo.
  assert.ok(operationsOf("SELECT '\\'; DELETE FROM t; -- '", "mysql").has("delete"));
  // `#` en Postgres es un operador, no un comentario.
  assert.ok(operationsOf("SELECT 1 # 2; DELETE FROM t", "postgresql").has("delete"));
  // `#` comentario de MySQL con un apostrofe no abre un string.
  assert.ok(operationsOf("SELECT 1 # it's\n; DELETE FROM t; -- '", "mysql").has("delete"));
  // E'...' escapa con `\` en Postgres.
  assert.ok(operationsOf("SELECT E'\\''; DELETE FROM t; -- '", "postgresql").has("delete"));
  // Sentencias opacas o desconocidas cuentan como todas.
  for (const sql of ["CALL borrar()", "EXECUTE stmt", "PREPARE s FROM @q", "DO $$ BEGIN DELETE FROM t; END $$"]) {
    assert.deepEqual(ops(sql, "postgresql"), ["ddl", "delete", "insert", "select", "update"], sql);
  }
  // SELECT ... INTO tabla (Postgres crea la tabla) y INTO OUTFILE.
  assert.ok(operationsOf("SELECT * INTO copia FROM t", "postgresql").has("ddl"));
  assert.ok(operationsOf("SELECT * FROM t INTO OUTFILE '/tmp/x'", "mysql").has("insert"));
});

test("assertOperations", () => {
  const ds = (blockedOperations: unknown, dialect = "mysql") => ({ blockedOperations, config: { database: { dialect } } });
  assert.doesNotThrow(() => assertOperations("DELETE FROM t", ds([])));
  assert.doesNotThrow(() => assertOperations("DELETE FROM t", ds(undefined)));
  assert.doesNotThrow(() => assertOperations("SELECT 1", ds(["delete", "ddl"])));
  assert.throws(() => assertOperations("DELETE FROM t", ds(["delete"])), { name: "BLOCKED_OPERATION" });
  assert.throws(() => assertOperations("SELECT 1", ds(["select"])), /SELECT operations are blocked/);
  assert.throws(() => assertOperations("ALTER TABLE t ADD b INT", ds(["ddl"], "postgresql")), {
    name: "BLOCKED_OPERATION",
  });
  // Valores desconocidos se ignoran.
  assert.doesNotThrow(() => assertOperations("SELECT 1", ds(["nada"])));
});

test("SQL Server y Oracle", () => {
  // [identificadores] de SQL Server: lo de adentro no son palabras clave.
  assert.deepEqual(ops("SELECT [delete], [update] FROM [dbo].[drop]", "mssql"), ["select"]);
  assert.deepEqual(ops("SELECT TOP 10 * FROM [orders]]x] WHERE a = 1", "mssql"), ["select"]);
  // SELECT ... INTO crea una tabla en SQL Server.
  assert.deepEqual(ops("SELECT * INTO copia FROM t", "mssql"), ["ddl", "insert", "select"]);
  assert.deepEqual(ops("MERGE INTO t USING u ON t.id = u.id WHEN MATCHED THEN UPDATE SET a = 1", "mssql"), [
    "delete",
    "insert",
    "update",
  ]);
  // Procedimientos: no se sabe qué hacen, cuentan como todo.
  assert.deepEqual(ops("EXEC sp_borrar 1", "mssql"), ["ddl", "delete", "insert", "select", "update"]);
  assert.deepEqual(ops("SELECT * FROM users WHERE ROWNUM <= 10", "oracle"), ["select"]);
  assert.deepEqual(ops('SELECT "delete" FROM "t"', "oracle"), ["select"]);
  assert.deepEqual(ops("BEGIN DELETE FROM t; END;", "oracle").includes("delete"), true);
  // SQL dinámico en medio de la sentencia: el texto va en un literal, cuenta como todo.
  const all = ["ddl", "delete", "insert", "select", "update"];
  assert.deepEqual(ops("SELECT 1 EXEC('DELETE FROM users')", "mssql"), all);
  assert.deepEqual(ops("SELECT 1 EXECUTE sp_executesql N'DELETE FROM users'", "mssql"), all);
  assert.deepEqual(ops("BEGIN EXECUTE IMMEDIATE 'DELETE FROM t'; END;", "oracle"), all);
  assert.deepEqual(ops("GRANT EXECUTE ON FUNCTION f TO bob", "postgres"), ["ddl"]);
  assert.deepEqual(ops("SELECT j.exec FROM jobs j", "postgres"), ["select"]);
  // `#` no es comentario fuera de MySQL.
  assert.deepEqual(ops("SELECT 1 # DELETE FROM t", "oracle").includes("delete"), true);
});

test("splitStatements: script con comentarios, strings con ; y cabecera", () => {
  const sql =
    "/* Blokay explorer · user=a */\n-- intro; con punto y coma\nSET NAMES utf8mb4;\n\n" +
    "CREATE TABLE t (id INT, body TEXT COMMENT 'a;b');\nINSERT INTO t VALUES (1, 'x; y'), (2, \"z;\");\n-- fin;\n";
  assert.deepEqual(splitStatements(sql, "mysql"), [
    "/* Blokay explorer · user=a */\n-- intro; con punto y coma\nSET NAMES utf8mb4;",
    "CREATE TABLE t (id INT, body TEXT COMMENT 'a;b');",
    "INSERT INTO t VALUES (1, 'x; y'), (2, \"z;\");",
  ]);
  assert.deepEqual(splitStatements("SELECT 1", "mysql"), ["SELECT 1"]);
  assert.deepEqual(splitStatements("SELECT 1; SELECT 2", "mssql"), ["SELECT 1; SELECT 2"]);
  // `\` escapa en MySQL (lectura por defecto del motor); en Postgres no.
  assert.deepEqual(splitStatements("INSERT INTO t VALUES ('C:\\\\x', 'it\\'s; ok');\nINSERT INTO u SELECT id FROM t;", "mysql"), [
    "INSERT INTO t VALUES ('C:\\\\x', 'it\\'s; ok');",
    "INSERT INTO u SELECT id FROM t;",
  ]);
  assert.deepEqual(splitStatements("SELECT 'a\\'; SELECT 2", "postgresql"), ["SELECT 'a\\';", "SELECT 2"]);
  assert.deepEqual(splitStatements("CREATE FUNCTION f() AS $$ SELECT 1; $$; SELECT 2", "postgresql"), [
    "CREATE FUNCTION f() AS $$ SELECT 1; $$;",
    "SELECT 2",
  ]);
});
