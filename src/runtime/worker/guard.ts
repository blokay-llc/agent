// Guard de consultas del explorador para usuarios sin permisos de admin (editores):
// solo lectura y sin las tablas que el admin les restringio. Lo que no se puede verificar se rechaza.

export type GuardCode = "RESTRICTED_TABLE" | "RESTRICTED_COLUMN" | "READ_ONLY" | "UNSUPPORTED_STATEMENT";

export class GuardError extends Error {
  public code: GuardCode;
  public key: string | null;
  constructor(code: GuardCode, message: string, key: string | null = null) {
    super(message);
    this.name = code;
    this.code = code;
    this.key = key;
  }
}

// Columna usada por la consulta (en cualquier parte: SELECT, WHERE, JOIN, ORDER BY...). `column: "*"` = la fila
// completa (todas sus columnas). `columns: null` = no se pudo saber.
export type ColumnRef = { table: string; column: string };
// `projection`: fuente de cada columna del resultado, en orden: la columna base si sale tal cual, "expr" si es una
// expresion y "opaque" si viene de una subconsulta/CTE/UNION. `indirect`: usos de columnas fuera de esa proyeccion
// directa (WHERE, JOIN, ORDER BY, funciones...). Los usa el enmascarado (`mask.ts`).
export type Projected = ColumnRef | "expr" | "opaque";
export type Inspection = {
  tables: string[];
  writes: boolean;
  columns?: ColumnRef[] | null;
  projection?: Projected[] | null;
  indirect?: ColumnRef[] | null;
};

// Tabla -> columnas que el editor no puede usar.
export type RestrictedColumns = Record<string, string[]>;

// Quita comentarios iniciales (la cabecera de Blokay) y el ";" final.
export const statementBody = (sql: string) => {
  let rest = sql;
  for (;;) {
    const next = rest.replace(/^\s*(?:\/\*[\s\S]*?\*\/|--[^\n]*(?:\n|$)|#[^\n]*(?:\n|$))/, "");
    if (next === rest) break;
    rest = next;
  }
  return rest.trim().replace(/;\s*$/, "").trim();
};

// EXPLAIN/DESCRIBE de una sentencia ("EXPLAIN ANALYZE SELECT ...", "EXPLAIN (FORMAT JSON) SELECT ..."): la sentencia
// de adentro, que es la que se inspecciona (el guard le antepone su propio EXPLAIN). null si no es un EXPLAIN.
const EXPLAIN_PREFIX =
  /^(?:EXPLAIN|DESCRIBE|DESC)\b(?:\s*\([^)]*\)|\s+(?:ANALYZE|ANALYSE|VERBOSE|EXTENDED|PARTITIONS|FORMAT\s*=\s*\w+))*\s*(?=(?:SELECT|WITH|TABLE|VALUES|UPDATE|DELETE|INSERT|REPLACE)\b|\()/i;

export const explainedStatement = (body: string): string | null => {
  const prefix = EXPLAIN_PREFIX.exec(body);
  return prefix ? body.slice(prefix[0].length) : null;
};

// SET de la sesion (`SET NAMES utf8mb4`, `SET @x = 1`, `SET search_path TO …`): no lee tablas ni escribe datos, y
// ningun motor le hace EXPLAIN. GLOBAL/PERSIST/PASSWORD/ROLE cambian el servidor o permisos: cuentan como escritura.
// Con un SELECT adentro (`SET @x = (SELECT …)`) no se puede verificar: null (va a EXPLAIN, que lo rechaza).
export const sessionSetInspection = (body: string): Inspection | null => {
  if (!/^SET\b/i.test(body)) return null;
  // `;` o `\` pueden esconder otra sentencia según cómo escape el servidor (NO_BACKSLASH_ESCAPES): se va a EXPLAIN.
  if (/[;\\]/.test(body)) return null;
  const text = body.replace(/'(?:[^'\\]|\\.|'')*'/g, "''");
  if (/\bSELECT\b/i.test(text)) return null;
  const writes = /^SET\s+(?:GLOBAL|PERSIST|PERSIST_ONLY|PASSWORD|ROLE|DEFAULT\s+ROLE|@@GLOBAL|@@PERSIST)\b/i.test(body);
  return { tables: [], writes, columns: [], projection: [], indirect: [] };
};

// DDL (CREATE/ALTER/DROP/TRUNCATE/RENAME): ningun motor le hace EXPLAIN, asi que las tablas salen del texto. Escribe
// siempre (con guard de solo lectura se rechaza). Columnas: null en tablas existentes (si tienen columnas
// restringidas o enmascaradas se rechaza); [] en una tabla nueva. Lo que lee otras tablas (CREATE TABLE … AS SELECT,
// LIKE) o no es una tabla/indice (vistas, triggers, procedimientos, GRANT…) no se puede verificar: se rechaza.
// null si no es DDL.
const ID = '(?:`(?:[^`]|``)+`|"(?:[^"]|"")+"|\\[[^\\]]+\\]|[\\w$]+)';
const QID = `${ID}(?:\\s*\\.\\s*${ID})*`;
const DDL_START = /^(?:CREATE|ALTER|DROP|TRUNCATE|RENAME|GRANT|REVOKE|COMMENT)\b/i;

export const ddlInspection = (body: string): Inspection | null => {
  if (!DDL_START.test(body)) return null;
  // Un batch (SQL Server) o un `;` pueden traer otra sentencia detrás del DDL, que la regex no vería.
  const plain = body.replace(/'(?:[^']|'')*'/g, "''");
  if (/;/.test(plain) || /\b(?:SELECT|INSERT|UPDATE|DELETE|MERGE|EXEC|EXECUTE|CALL|DECLARE|BEGIN|GO)\b/i.test(plain.replace(/^CREATE\s+(?:TEMPORARY\s+|TEMP\s+)?TABLE[\s\S]*$/i, ""))) {
    throw new GuardError("UNSUPPORTED_STATEMENT", "Only one DDL statement at a time: this batch is not supported for this user");
  }
  const existing = (names: string[]): Inspection => ({ tables: names.map(bareName), writes: true, columns: null });
  const list = (text: string) => [...text.matchAll(new RegExp(QID, "g"))].map((m) => m[0]);

  const create = new RegExp(
    `^CREATE\\s+(?:(?:GLOBAL|LOCAL)\\s+)?(?:TEMPORARY\\s+|TEMP\\s+|UNLOGGED\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(${QID})([\\s\\S]*)$`,
    "i"
  ).exec(body);
  if (create) {
    if (/^\s*(?:\(\s*)?LIKE\b/i.test(create[2]) || /\b(?:SELECT|TABLE)\b/i.test(create[2].replace(/'(?:[^']|'')*'/g, ""))) {
      throw new GuardError("UNSUPPORTED_STATEMENT", "CREATE TABLE from another table is not supported for this user");
    }
    return { tables: [bareName(create[1])], writes: true, columns: [] };
  }
  const index = new RegExp(
    `^CREATE\\s+(?:UNIQUE\\s+|FULLTEXT\\s+|SPATIAL\\s+)?INDEX\\b[\\s\\S]*?\\bON\\s+(?:ONLY\\s+)?(${QID})`,
    "i"
  ).exec(body);
  if (index) return existing([index[1]]);
  const alter = new RegExp(`^ALTER\\s+(?:ONLINE\\s+|IGNORE\\s+)?TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?(${QID})`, "i").exec(body);
  if (alter) return existing([alter[1]]);
  const drop = /^DROP\s+(?:TEMPORARY\s+)?TABLE\s+(?:IF\s+EXISTS\s+)?([\s\S]+?)(?:\s+(?:CASCADE|RESTRICT|PURGE))?$/i.exec(body);
  if (drop) return existing(list(drop[1]));
  const truncate = /^TRUNCATE\s+(?:TABLE\s+)?(?:ONLY\s+)?([\s\S]+?)(?:\s+(?:RESTART|CONTINUE)\s+IDENTITY)?(?:\s+(?:CASCADE|RESTRICT))?$/i.exec(body);
  if (truncate) return existing(list(truncate[1]));
  const rename = /^RENAME\s+TABLES?\s+([\s\S]+)$/i.exec(body);
  if (rename) return existing(list(rename[1]).filter((name) => !/^TO$/i.test(name)));
  const dropIndex = new RegExp(`^DROP\\s+INDEX\\s+${QID}\\s+ON\\s+(${QID})`, "i").exec(body);
  if (dropIndex) return existing([dropIndex[1]]);
  throw new GuardError("UNSUPPORTED_STATEMENT", "This kind of statement is not supported for this user");
};

// Ultima parte de un identificador ("db"."users", `users`, [users]) sin comillas.
export const bareName = (identifier: string) =>
  (identifier.split(".").pop() || "").replace(/^[`"[]|[`"\]]$/g, "").replace(/``/g, "`");

// Recorre el JSON de un plan y junta los valores de `key`.
export function collect(node: unknown, key: string, out: string[] = []): string[] {
  if (Array.isArray(node)) node.forEach((child) => collect(child, key, out));
  else if (node && typeof node === "object") {
    for (const [k, value] of Object.entries(node)) {
      if (k === key && typeof value === "string") out.push(value);
      else collect(value, key, out);
    }
  }
  return out;
}

// Alguna clave booleana del plan en true (MySQL marca "update"/"delete"/"insert" en las tablas que modifica).
export function hasFlag(node: unknown, keys: string[]): boolean {
  if (Array.isArray(node)) return node.some((child) => hasFlag(child, keys));
  if (node && typeof node === "object") {
    return Object.entries(node).some(
      ([k, value]) => (keys.includes(k) && value === true) || hasFlag(value, keys)
    );
  }
  return false;
}

// Tablas `schema`.`tabla` de la consulta expandida de MySQL (nota 1003 de SHOW WARNINGS tras EXPLAIN): ahi salen
// los nombres reales aunque la consulta use alias o vistas. `db`.`alias`.`col` (columnas) no cuenta.
export function qualifiedTables(expanded: string): string[] {
  const out: string[] = [];
  const re = /(?<![`.\w])`((?:[^`]|``)+)`\.`((?:[^`]|``)+)`(?![.`\w])/g;
  for (const match of expanded.matchAll(re)) out.push(match[2].replace(/``/g, "`"));
  return out;
}

const BT_ID = "`((?:[^`]|``)+)`";
const unquoteBt = (s: string) => s.replace(/``/g, "`");

// Alias -> tabla de la consulta expandida de MySQL (`db`.`tabla` `alias` en el FROM).
export function mysqlAliases(expanded: string): Map<string, string> {
  const aliases = new Map<string, string>();
  const re = new RegExp(`(?<![\`.\\w])${BT_ID}\\.${BT_ID}\\s+(?:AS\\s+)?${BT_ID}`, "gi");
  for (const m of expanded.matchAll(re)) aliases.set(unquoteBt(m[3]).toLowerCase(), unquoteBt(m[2]));
  return aliases;
}

// Referencias `db`.`tabla_o_alias`.`col` de un texto de la consulta expandida, con el alias resuelto.
export function mysqlRefs(text: string, aliases: Map<string, string>): ColumnRef[] {
  const out: ColumnRef[] = [];
  const re = new RegExp(`(?<![\`.\\w])${BT_ID}\\.${BT_ID}\\.${BT_ID}(?![.\`\\w])`, "g");
  for (const m of text.matchAll(re)) {
    const owner = unquoteBt(m[2]);
    out.push({ table: aliases.get(owner.toLowerCase()) ?? owner, column: unquoteBt(m[3]) });
  }
  return out;
}

// Columnas `db`.`tabla_o_alias`.`col` de la consulta expandida de MySQL, con el alias resuelto a su tabla
// (`db`.`tabla` `alias` en el FROM). SELECT * ya viene expandido a sus columnas.
export function qualifiedColumns(expanded: string): ColumnRef[] {
  return mysqlRefs(expanded, mysqlAliases(expanded));
}

// Claves del plan de Postgres que no son expresiones.
const PLAN_META = new Set([
  "Node Type",
  "Relation Name",
  "Alias",
  "Schema",
  "Index Name",
  "Strategy",
  "Join Type",
  "Parent Relationship",
  "Subplan Name",
  "CTE Name",
  "Scan Direction",
  "Partial Mode",
  "Operation",
  "Command",
  "Sort Method",
  "Function Name",
]);

// Alias -> relacion de un plan de Postgres ("Relation Name"/"Alias" de cada nodo).
export function pgAliases(plan: unknown): Map<string, string> {
  const aliases = new Map<string, string>();
  const walk = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object") return;
    const rec = node as Record<string, unknown>;
    if (typeof rec["Relation Name"] === "string") {
      const rel = rec["Relation Name"] as string;
      aliases.set(String(rec["Alias"] ?? rel).toLowerCase(), rel);
    }
    Object.values(rec).forEach(walk);
  };
  walk(plan);
  return aliases;
}

const PG_IDENT = `(?:"(?:[^"]|"")+"|[A-Za-z_][\\w$]*)`;
const pgBare = (s: string) => (s.startsWith('"') ? s.slice(1, -1).replace(/""/g, '"') : s.toLowerCase());

// Referencias `alias.col` (o `alias.*`) de una expresion del plan, sin literales. `table: null` = alias que no es
// una relacion base (subconsulta, CTE, UNION).
export function pgRefs(text: string, aliases: Map<string, string>): { table: string | null; column: string }[] {
  const ref = new RegExp(`(?<![\\w$."])(${PG_IDENT})\\.(${PG_IDENT}|\\*)`, "g");
  const out: { table: string | null; column: string }[] = [];
  for (const m of text.replace(/'(?:[^']|'')*'/g, "''").matchAll(ref)) {
    out.push({ table: aliases.get(pgBare(m[1]).toLowerCase()) ?? null, column: m[2] === "*" ? "*" : pgBare(m[2]) });
  }
  return out;
}

// Recorre las expresiones de un plan: `visit(clave, texto)` por cada string que no es metadato.
export function pgExpressions(plan: unknown, visit: (key: string, text: string, node: unknown) => void) {
  const walk = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (PLAN_META.has(key)) continue;
      if (typeof value === "string") visit(key, value, node);
      else if (Array.isArray(value) && value.every((v) => typeof v === "string")) {
        (value as string[]).forEach((v) => visit(key, v, node));
      } else walk(value);
    }
  };
  walk(plan);
}

// Columnas que usa un plan de `EXPLAIN (VERBOSE, FORMAT JSON)`: las expresiones van calificadas con el alias de cada
// relacion (`u.secret`, `u.*` para la fila completa), que se resuelve con "Relation Name"/"Alias" del mismo plan.
export function planColumns(plan: unknown): ColumnRef[] {
  const aliases = pgAliases(plan);
  const out: ColumnRef[] = [];
  pgExpressions(plan, (_key, text) => {
    for (const r of pgRefs(text, aliases)) if (r.table) out.push({ table: r.table, column: r.column });
  });
  return out;
}

// Rechaza si la consulta usa una columna restringida (o la fila completa de una tabla con columnas restringidas).
function assertColumns(inspection: Inspection, restricted: RestrictedColumns) {
  const byTable = new Map<string, Set<string>>();
  for (const [table, cols] of Object.entries(restricted)) {
    if (cols.length) byTable.set(table.toLowerCase(), new Set(cols.map((c) => c.toLowerCase())));
  }
  if (!byTable.size) return;
  const touched = inspection.tables.some((t) => byTable.has(t.toLowerCase()));
  if (!touched) return;
  if (!inspection.columns) {
    throw new GuardError("UNSUPPORTED_STATEMENT", "Could not resolve the columns used by the query");
  }
  for (const ref of inspection.columns) {
    const cols = byTable.get(ref.table.toLowerCase());
    if (!cols) continue;
    if (ref.column === "*" || cols.has(ref.column.toLowerCase())) {
      const column = ref.column === "*" ? [...cols][0] : ref.column;
      throw new GuardError(
        "RESTRICTED_COLUMN",
        `Column ${ref.table}.${column} is restricted for this user`,
        `${ref.table}.${column}`
      );
    }
  }
}

// Rechaza si la inspeccion escribe o toca una tabla (o columna) restringida.
export function assertAllowed(
  inspection: Inspection,
  restricted: string[],
  columns: RestrictedColumns = {},
  readOnly = true
) {
  if (readOnly && inspection.writes) {
    throw new GuardError("READ_ONLY", "Only read queries are allowed for this user");
  }
  const blocked = new Set(restricted.map((name) => name.toLowerCase()));
  const hit = inspection.tables.find((table) => blocked.has(table.toLowerCase()));
  if (hit) {
    throw new GuardError("RESTRICTED_TABLE", `Table ${hit} is restricted for this user`, hit);
  }
  assertColumns(inspection, columns);
}

export const guardException = (err: GuardError) => ({
  type: "exception",
  content: { name: err.code, message: err.message, key: err.key, description: "" },
});
