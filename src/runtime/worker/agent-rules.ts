import { GuardError, Inspection, assertAllowed } from "./guard";
import { assertMasked, maskValue } from "./mask";

// Reglas locales del agent.yaml que viajan con cada datasource (`agentRules`) y aplican a las consultas de bloques y
// monitors. Son las mismas garantías que el SQL directo: antes de correr, la consulta pasa por el guard estricto con
// EXPLAIN (tablas reales aunque use alias o vistas; columnas enmascaradas solo se pueden seleccionar tal cual). Los
// parámetros (`:id`) se reemplazan para el EXPLAIN por un literal numérico o NULL. Encima va una revisión por texto,
// conservadora: SQL dinámico o construcciones que esconden nombres se rechazan, y una palabra igual a una tabla
// bloqueada rechaza la consulta aunque esté en un texto o comentario.

export type AgentRules = {
  /** Tablas que no se pueden usar (`allow.blocked_tables`). */
  restrictedTables?: string[];
  /** Tabla → columnas que salen tapadas (`mask`). */
  maskedColumns?: Record<string, string[]>;
};

export class AgentRuleError extends Error {
  constructor(public key: string, message = `Table ${key} is blocked by this agent (agent.yaml)`) {
    super(message);
    this.name = "AGENT_BLOCKED_TABLE";
  }
}

// Construcciones que arman o esconden SQL y que EXPLAIN no ve: SQL dinámico (EXECUTE, PREPARE, DO, sp_executesql,
// EXEC, DBMS_SQL…), funciones que leen tablas a partir de un texto, identificadores con escapes Unicode de Postgres
// (`U&"…"`) y comentarios ejecutables de MySQL (`/*! … */`).
const HIDDEN_SQL =
  /\/\*[!+]|\bU&["']|\b(?:EXECUTE|PREPARE|DEALLOCATE|DO|CALL|EXEC)\b|\b(?:sp_executesql|sp_sqlexec|openrowset|opendatasource|openquery|dbms_sql|dbms_xmlgen|dbms_xmlquery|xmlquery|xmltable|(?:table|query|cursor|schema|database)_to_xml\w*|ts_stat|dblink\w*|pg_read_(?:binary_)?file|pg_ls_\w+|pg_stat_file|lo_(?:get|export|import|open)|loread|load_file|sys_eval|sys_exec)\b/i;

const bare = (name: string) => name.toLowerCase().split(".").pop()!.replace(/[`"[\]]/g, "");

const mentions = (sql: string, table: string) => {
  const name = bare(table).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\w$])${name}($|[^\\w$])`, "i").test(sql);
};

export const hasRules = (rules: AgentRules | undefined): rules is AgentRules =>
  Boolean(rules && ((rules.restrictedTables?.length ?? 0) > 0 || Object.keys(rules.maskedColumns ?? {}).length > 0));

/** El SQL de un bloque tiene que ser texto: un objeto (`{ text }`) se saltaría las reglas y el chequeo de operaciones. */
export function assertSqlText(sql: unknown): asserts sql is string {
  if (typeof sql !== "string") throw new TypeError("SQL must be a string");
}

/**
 * Revisión por texto, sobre el SQL tal cual (sin quitar comentarios ni literales, que se pueden usar para esconder
 * partes): rechaza SQL dinámico y cualquier mención de una tabla bloqueada.
 */
export function assertAgentTables(sql: string, rules: AgentRules) {
  if (HIDDEN_SQL.test(sql)) {
    throw new AgentRuleError("", "Dynamic SQL is not allowed by this agent while agent.yaml has blocked tables or masked columns");
  }
  for (const table of rules.restrictedTables ?? []) if (mentions(sql, table)) throw new AgentRuleError(table);
}

/** SQL para el EXPLAIN: los `:parámetros` (en el mismo orden que los conectores) como número o NULL. */
export function inlineForInspection(sql: string, replacements: Record<string, unknown> = {}): string {
  let out = sql;
  for (const key of Object.keys(replacements).sort((a, b) => b.length - a.length)) {
    const value = replacements[key];
    const literal = typeof value === "number" && Number.isFinite(value) ? String(value) : typeof value === "boolean" ? (value ? "1" : "0") : "NULL";
    out = out.split(`:${key}`).join(literal);
  }
  return out;
}

/**
 * Guard estricto sobre la inspección (EXPLAIN) de la consulta: ninguna tabla bloqueada, y las columnas enmascaradas
 * solo seleccionadas tal cual. Devuelve las posiciones del resultado a tapar (null = ninguna).
 */
export function assertInspection(inspection: Inspection, rules: AgentRules): boolean[] | null {
  try {
    assertAllowed(inspection, rules.restrictedTables ?? [], {}, false);
    return assertMasked(inspection, rules.maskedColumns ?? {});
  } catch (err) {
    if (err instanceof GuardError) throw new AgentRuleError(err.key ?? "", `${err.message} (agent.yaml)`);
    throw err;
  }
}

/** Filas de un bloque (objetos) con las columnas de esas posiciones tapadas. */
export function maskRows(rows: unknown, positions: boolean[] | null): unknown {
  if (!positions || !positions.some(Boolean) || !Array.isArray(rows)) return rows;
  return rows.map((row) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return row;
    const entries = Object.entries(row);
    // Nombres repetidos colapsan en un objeto y las posiciones dejarían de coincidir.
    if (entries.length !== positions.length) {
      throw new AgentRuleError("", "The query returns repeated column names next to a masked column: give each column its own alias");
    }
    const out: Record<string, unknown> = {};
    entries.forEach(([key, value], i) => (out[key] = positions[i] ? maskValue(value) : value));
    return out;
  });
}
