// Operaciones bloqueadas por datasource (global: admins, editores, bloques, explorador, MCP e IA). Antes de mandar
// SQL del usuario a la BD se clasifica cada sentencia en operaciones y se rechaza si alguna esta bloqueada.
//
// Es un analisis lexico conservador: ante la duda bloquea de mas. Lo que no se puede clasificar (CALL, EXECUTE,
// PREPARE, DO, sentencias desconocidas) cuenta como todas las operaciones. No ve lo que hacen las funciones o
// procedimientos del motor (`SELECT fn_que_borra()`): para una garantia total, el usuario de BD del datasource
// tambien debe tener solo los permisos necesarios.

export const OPERATIONS = ["select", "insert", "update", "delete", "ddl"] as const;
export type Operation = (typeof OPERATIONS)[number];

export type Dialect = "mysql" | "mariadb" | "postgresql" | "mssql" | "oracle" | string;

type Token = { word: string } | { punct: string; at?: number };

const isWordStart = (ch: string) => /[A-Za-z_\u0080-￿]/.test(ch);
const isWordChar = (ch: string) => /[\w$\u0080-￿]/.test(ch);

// Tokens (palabras en mayuscula y signos) sin strings, identificadores entre comillas ni comentarios.
// `backslash`: si `\` escapa dentro de strings. Depende de la config del motor (sql_mode NO_BACKSLASH_ESCAPES,
// standard_conforming_strings), asi que se analiza con ambas lecturas y se unen los resultados.
export function tokenize(sql: string, dialect: Dialect, backslash: boolean): Token[] {
  // MySQL/MariaDB: backticks, `#` y `/*! */`. Postgres: dollar quoting y E''. SQL Server: [identificadores].
  const mysql = dialect !== "postgresql" && dialect !== "mssql" && dialect !== "oracle";
  const pg = dialect === "postgresql";
  const mssql = dialect === "mssql";
  const out: Token[] = [];
  let i = 0;
  const n = sql.length;

  const skipQuoted = (quote: string, escapes: boolean) => {
    i++;
    while (i < n) {
      const ch = sql[i];
      if (escapes && ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === quote) {
        if (sql[i + 1] === quote) {
          i += 2;
          continue;
        }
        i++;
        return;
      }
      i++;
    }
  };

  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // Comentarios. En MySQL `--` solo es comentario seguido de espacio o control (`1--1` es una resta) y `/*!`
    // es codigo ejecutable: su contenido se analiza como SQL.
    if (ch === "-" && next === "-" && (!mysql || i + 2 >= n || /[\s\x00-\x1f]/.test(sql[i + 2]))) {
      while (i < n && sql[i] !== "\n") i++;
      continue;
    }
    if (mysql && ch === "#") {
      while (i < n && sql[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      const executable = mysql && /^\/\*(?:!|M!)/.test(sql.slice(i, i + 4));
      if (executable) {
        i += sql[i + 2] === "M" ? 4 : 3;
        while (i < n && /\d/.test(sql[i])) i++;
        continue;
      }
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? n : end + 2;
      continue;
    }
    if (mysql && ch === "*" && next === "/") {
      // Cierre de un `/*!...*/`.
      i += 2;
      continue;
    }

    // Strings e identificadores entre comillas.
    if (ch === "'") {
      // E'...' de Postgres siempre escapa con `\`.
      const eString = pg && /[eE]/.test(sql[i - 1] || "") && !isWordChar(sql[i - 2] || " ");
      skipQuoted("'", backslash || eString);
      out.push({ punct: "'" });
      continue;
    }
    if (ch === '"') {
      skipQuoted('"', mysql && backslash);
      out.push({ punct: '"' });
      continue;
    }
    if (mssql && ch === "[") {
      // [identificador] de SQL Server; `]]` escapa un `]`.
      i++;
      while (i < n) {
        if (sql[i] === "]") {
          if (sql[i + 1] === "]") {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      out.push({ punct: "[" });
      continue;
    }
    if (mysql && ch === "`") {
      skipQuoted("`", false);
      out.push({ punct: "`" });
      continue;
    }
    // Dollar quoting de Postgres: $$...$$ o $tag$...$tag$ (no `$1` ni `a$b`).
    if (pg && ch === "$" && !(i > 0 && isWordChar(sql[i - 1]))) {
      const tag = /^\$(?:[A-Za-z_\u0080-￿][\w\u0080-￿]*)?\$/.exec(sql.slice(i));
      if (tag) {
        const end = sql.indexOf(tag[0], i + tag[0].length);
        i = end === -1 ? n : end + tag[0].length;
        out.push({ punct: "$" });
        continue;
      }
    }

    if (isWordStart(ch)) {
      let j = i + 1;
      while (j < n && isWordChar(sql[j])) j++;
      out.push({ word: sql.slice(i, j).toUpperCase() });
      i = j;
      continue;
    }

    if (/[0-9]/.test(ch)) {
      // Numeros (y en MySQL identificadores que empiezan por digito): no son palabras clave.
      let j = i + 1;
      while (j < n && isWordChar(sql[j])) j++;
      out.push({ punct: "0" });
      i = j;
      continue;
    }

    out.push(ch === ";" ? { punct: ch, at: i } : { punct: ch });
    i++;
  }
  return out;
}

// Sentencias del script (separadas por `;` fuera de strings y comentarios), sin las vacias. Solo MySQL/MariaDB y
// Postgres (en SQL Server y Oracle un `;` puede ir dentro de un bloque BEGIN…END): si no, el SQL entero.
// `\` se lee como lo hace el motor por defecto: escapa en MySQL/MariaDB (sin NO_BACKSLASH_ESCAPES) y no en Postgres
// (standard_conforming_strings). Si el motor lo lee distinto, una parte mal cortada falla o trae dos sentencias, y el
// EXPLAIN del guard (una sola sentencia por llamada) la rechaza antes de correrla.
export function splitStatements(sql: string, dialect: Dialect): string[] {
  if (dialect === "mssql" || dialect === "oracle") return [sql];
  const backslash = dialect !== "postgresql";
  const cuts = tokenize(sql, dialect, backslash)
    .filter((t): t is { punct: string; at: number } => "punct" in t && t.punct === ";" && t.at !== undefined)
    .map((t) => t.at);
  const parts: string[] = [];
  let start = 0;
  for (const at of [...cuts, sql.length]) {
    const part = sql.slice(start, at + 1);
    start = at + 1;
    // Solo comentarios o espacios: no es una sentencia.
    if (tokenize(part, dialect, backslash).some((t) => !("punct" in t && t.punct === ";"))) parts.push(part.trim());
  }
  return parts.length ? parts : [sql];
}

const ALL: Operation[] = [...OPERATIONS];

// Primera palabra de la sentencia → operaciones. Las que no estan aca (y no son de control) cuentan como todas.
const LEADING: Record<string, Operation[]> = {
  SELECT: ["select"],
  WITH: [],
  TABLE: ["select"],
  VALUES: [],
  SHOW: ["select"],
  DESCRIBE: ["select"],
  DESC: ["select"],
  EXPLAIN: ["select"],
  HANDLER: ["select"],
  FETCH: ["select"],
  DECLARE: [],
  INSERT: ["insert"],
  REPLACE: ["insert"],
  UPDATE: ["update"],
  DELETE: ["delete"],
  MERGE: ["insert", "update", "delete"],
  UPSERT: ["insert", "update"],
  LOAD: ["insert"],
  COPY: ["select", "insert"],
  TRUNCATE: ["delete", "ddl"],
  CREATE: ["ddl"],
  ALTER: ["ddl"],
  DROP: ["ddl"],
  RENAME: ["ddl"],
  COMMENT: ["ddl"],
  GRANT: ["ddl"],
  REVOKE: ["ddl"],
  ANALYZE: ["ddl"],
  OPTIMIZE: ["ddl"],
  REPAIR: ["ddl"],
  VACUUM: ["ddl"],
  REINDEX: ["ddl"],
  CLUSTER: ["ddl"],
  REFRESH: ["ddl"],
  SECURITY: ["ddl"],
  IMPORT: ["ddl"],
  // Control de sesion y transaccion: no tocan datos por si mismos.
  SET: [],
  RESET: [],
  USE: [],
  BEGIN: [],
  START: [],
  COMMIT: [],
  END: [],
  ROLLBACK: [],
  SAVEPOINT: [],
  RELEASE: [],
  LOCK: [],
  UNLOCK: [],
  DEALLOCATE: [],
  DISCARD: [],
  CLOSE: [],
  MOVE: [],
};

// Sentencia (tokens hasta `;`) → operaciones.
function statementOperations(tokens: Token[]): Set<Operation> {
  const ops = new Set<Operation>();
  const words = tokens.map((t) => ("word" in t ? t.word : null));
  const first = words.find((w, k) => w !== null || (tokens[k] as { punct: string }).punct !== "(");
  if (first === undefined) return ops;
  if (first === null) ALL.forEach((op) => ops.add(op));
  else (LEADING[first] ?? ALL).forEach((op) => ops.add(op));

  const readLike = first === "SELECT" || first === "WITH" || first === "VALUES" || first === "TABLE" || first === null;
  const punctAt = (k: number) => (tokens[k] && "punct" in tokens[k] ? (tokens[k] as { punct: string }).punct : null);

  // INSERT/REPLACE/MERGE ... INTO: el INTO es de la escritura, no un SELECT ... INTO.
  let writing = false;
  words.forEach((word, k) => {
    if (word === null) return;
    const prev = words[k - 1];
    const call = punctAt(k + 1) === "("; // INSERT(), REPLACE(): funciones de texto
    switch (word) {
      case "SELECT":
        ops.add("select");
        break;
      case "INSERT":
      case "REPLACE":
        if (!call) {
          ops.add("insert");
          writing = true;
        }
        break;
      case "UPDATE":
        // FOR UPDATE / FOR NO KEY UPDATE (bloqueo de filas), ON UPDATE (FK o CURRENT_TIMESTAMP en DDL).
        if (prev !== "FOR" && prev !== "ON" && !(prev === "KEY" && words[k - 2] === "NO")) ops.add("update");
        break;
      case "DELETE":
        if (prev !== "ON") ops.add("delete");
        break;
      case "MERGE":
        if (!call) {
          ["insert", "update", "delete"].forEach((op) => ops.add(op as Operation));
          writing = true;
        }
        break;
      case "TRUNCATE":
        if (!call) {
          ops.add("delete");
          ops.add("ddl");
        }
        break;
      case "CREATE":
      case "ALTER":
      case "DROP":
        ops.add("ddl");
        break;
      case "EXEC":
      case "EXECUTE":
      case "IMMEDIATE":
        // SQL dinámico en medio de la sentencia (`SELECT 1 EXEC('DELETE …')` en un batch de SQL Server sin `;`,
        // `BEGIN EXECUTE IMMEDIATE '…'` en Oracle): el texto va en un literal y no se puede leer. GRANT/REVOKE EXECUTE
        // es un permiso y `t.exec` una columna.
        if (prev !== "GRANT" && prev !== "REVOKE" && punctAt(k - 1) !== ".") ALL.forEach((op) => ops.add(op));
        break;
      case "INTO":
        // SELECT ... INTO tabla (Postgres crea la tabla) / INTO OUTFILE (MySQL escribe un archivo). INTO @var no.
        if (readLike && !writing && punctAt(k + 1) !== "@" && punctAt(k + 1) !== ":") {
          ops.add("insert");
          ops.add("ddl");
        }
        break;
    }
  });
  return ops;
}

// Todas las operaciones que hace el SQL (todas sus sentencias, con ambas lecturas de `\`).
export function operationsOf(sql: string, dialect: Dialect): Set<Operation> {
  const ops = new Set<Operation>();
  for (const backslash of [true, false]) {
    let current: Token[] = [];
    const flush = () => {
      statementOperations(current).forEach((op) => ops.add(op));
      current = [];
    };
    for (const token of tokenize(sql, dialect, backslash)) {
      if ("punct" in token && token.punct === ";") flush();
      else current.push(token);
    }
    flush();
  }
  return ops;
}

// Normaliza lo que manda el backend: solo operaciones conocidas.
export const blockedOf = (value: unknown): Operation[] =>
  Array.isArray(value) ? OPERATIONS.filter((op) => value.includes(op)) : [];

export class BlockedOperationError extends Error {
  public code = "BLOCKED_OPERATION";
  public operation: Operation;
  constructor(operation: Operation) {
    super(`${operation.toUpperCase()} operations are blocked on this datasource`);
    this.name = "BLOCKED_OPERATION";
    this.operation = operation;
  }
}

// Lanza `BlockedOperationError` si el SQL hace alguna operacion bloqueada del datasource.
export function assertOperations(sql: string, datasource: { blockedOperations?: unknown; config?: any }) {
  const blocked = blockedOf(datasource?.blockedOperations);
  if (!blocked.length) return;
  const ops = operationsOf(sql, datasource?.config?.database?.dialect || "mysql");
  const hit = blocked.find((op) => ops.has(op));
  if (hit) throw new BlockedOperationError(hit);
}
