// Columnas enmascaradas (guard de editores): el editor puede seleccionarlas tal cual, pero el valor sale tapado
// (`j***@dominio.com`). Cualquier otro uso (WHERE, JOIN, ORDER BY, GROUP BY, funciones, subconsultas, UNION) se
// rechaza, porque permitiria deducir el valor. Lo que no se puede verificar se rechaza.
import {
  ColumnRef,
  GuardError,
  Inspection,
  Projected,
  RestrictedColumns,
  mysqlAliases,
  mysqlRefs,
  pgAliases,
  pgExpressions,
  pgRefs,
} from "./guard";

// Items de la lista del SELECT externo (select#1) de la consulta expandida de MySQL; null si no se encuentra.
export function mysqlSelectList(expanded: string): string[] | null {
  const marker = expanded.indexOf("/* select#1 */");
  const rest = marker >= 0 ? expanded.slice(marker + "/* select#1 */".length) : expanded;
  const head = /^\s*select\s+/i.exec(rest);
  if (!head) return null;
  const body = rest.slice(head[0].length);
  const items: string[] = [];
  let depth = 0;
  let start = 0;
  let i = 0;
  for (; i < body.length; i++) {
    const ch = body[i];
    if (ch === "`" || ch === "'" || ch === '"') {
      const quote = ch;
      i++;
      while (i < body.length) {
        if (body[i] === "\\" && quote !== "`") i++;
        else if (body[i] === quote) {
          if (body[i + 1] === quote) i++;
          else break;
        }
        i++;
      }
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (depth === 0 && ch === ",") {
      items.push(body.slice(start, i));
      start = i + 1;
    } else if (depth === 0 && /\s/.test(ch) && /^\s(?:from|union|where|group|order|limit)\b/i.test(body.slice(i))) {
      break;
    }
  }
  items.push(body.slice(start, i));
  return items.map((item) => item.trim()).filter(Boolean);
}

const MYSQL_REF = /^`(?:[^`]|``)+`\.`(?:[^`]|``)+`\.`(?:[^`]|``)+`$/;
const MYSQL_TWO_PART = /(?<![`.\w])`(?:[^`]|``)+`\.`(?:[^`]|``)+`(?![.`\w])/;

// Proyeccion e usos indirectos de la consulta expandida de MySQL.
export function mysqlProjection(expanded: string): { projection: Projected[] | null; indirect: ColumnRef[] } {
  const aliases = mysqlAliases(expanded);
  const indirect = mysqlRefs(expanded, aliases);
  const list = mysqlSelectList(expanded);
  if (!list) return { projection: null, indirect };
  const projection = list.map((item): Projected => {
    const expr = item.replace(/\s+AS\s+`(?:[^`]|``)+`\s*$/i, "").trim();
    if (MYSQL_REF.test(expr)) {
      const ref = mysqlRefs(expr, aliases)[0];
      if (ref) {
        // Esta aparicion es la proyeccion directa: no cuenta como uso indirecto.
        const k = indirect.findIndex((r) => r.table === ref.table && r.column === ref.column);
        if (k >= 0) indirect.splice(k, 1);
        return ref;
      }
    }
    // `alias`.`col` sin base de datos: columna de una tabla derivada o CTE.
    if (MYSQL_TWO_PART.test(expr)) return "opaque";
    return "expr";
  });
  return { projection, indirect };
}

const PG_BARE_REF = /^(?:"(?:[^"]|"")+"|[A-Za-z_][\w$]*)\.(?:"(?:[^"]|"")+"|[A-Za-z_][\w$]*)$/;

// Proyeccion (Output del nodo raiz) e usos indirectos de un plan de `EXPLAIN (VERBOSE, FORMAT JSON)`.
export function pgProjection(plan: unknown): { projection: Projected[] | null; indirect: ColumnRef[] } {
  const aliases = pgAliases(plan);
  const indirect: ColumnRef[] = [];
  pgExpressions(plan, (key, text) => {
    // Una columna que un nodo solo pasa hacia arriba (`u.email` en su Output) no es un uso.
    if (key === "Output" && PG_BARE_REF.test(text.trim())) return;
    for (const r of pgRefs(text, aliases)) if (r.table) indirect.push({ table: r.table, column: r.column });
  });
  const root = Array.isArray(plan) ? (plan[0] as { Plan?: { Output?: unknown } } | undefined)?.Plan : null;
  const output = root?.Output;
  if (!Array.isArray(output)) return { projection: null, indirect };
  const projection = output.map((item): Projected => {
    const text = String(item).trim();
    const refs = pgRefs(text, aliases);
    if (PG_BARE_REF.test(text) && refs.length === 1 && refs[0].table) {
      return { table: refs[0].table, column: refs[0].column };
    }
    return refs.some((r) => r.table === null) ? "opaque" : "expr";
  });
  return { projection, indirect };
}

// Valida el uso de columnas enmascaradas y devuelve, por posicion del resultado, cuales enmascarar (null = ninguna).
export function assertMasked(inspection: Inspection, masked: RestrictedColumns): boolean[] | null {
  const byTable = new Map<string, Set<string>>();
  for (const [table, cols] of Object.entries(masked || {})) {
    if (Array.isArray(cols) && cols.length) {
      byTable.set(table.toLowerCase(), new Set(cols.map((c) => String(c).toLowerCase())));
    }
  }
  if (!byTable.size) return null;
  if (!inspection.tables.some((t) => byTable.has(t.toLowerCase()))) return null;
  if (!inspection.columns) {
    throw new GuardError("UNSUPPORTED_STATEMENT", "Could not resolve the columns used by the query");
  }
  const isMasked = (ref: ColumnRef) => {
    const cols = byTable.get(ref.table.toLowerCase());
    return Boolean(cols && (ref.column === "*" || cols.has(ref.column.toLowerCase())));
  };
  if (!inspection.columns.some(isMasked)) return null;
  if (!inspection.projection || !inspection.indirect) {
    throw new GuardError("UNSUPPORTED_STATEMENT", "Could not resolve how masked columns are used");
  }
  const misuse = inspection.indirect.find(isMasked);
  if (misuse) {
    const name = `${misuse.table}.${misuse.column}`;
    throw new GuardError(
      "RESTRICTED_COLUMN",
      `Column ${name} is masked for this user: it can only be selected as is (not filtered, joined, sorted, grouped or transformed)`,
      name
    );
  }
  if (inspection.projection.includes("opaque")) {
    throw new GuardError(
      "RESTRICTED_COLUMN",
      "Masked columns can't be read through subqueries, CTEs or UNION",
      null
    );
  }
  const positions = inspection.projection.map((p) => typeof p === "object" && isMasked(p));
  return positions.some(Boolean) ? positions : null;
}

// Valor tapado: emails conservan la primera letra y el dominio; el resto, primera letra y los dos ultimos.
export function maskValue(value: unknown): unknown {
  if (value === null || value === undefined || value === "") return value;
  const text = typeof value === "object" ? JSON.stringify(value) : String(value);
  const at = text.indexOf("@");
  if (at > 0 && !/\s/.test(text)) return `${text[0]}***${text.slice(at)}`;
  if (text.length <= 4) return "****";
  return `${text[0]}${"*".repeat(Math.min(text.length - 3, 8))}${text.slice(-2)}`;
}

// Aplica el enmascarado a un resultado `table()`. Si las columnas no cuadran (nombres repetidos que el driver
// colapsa) se rechaza: no se puede saber cual tapar.
export function maskResult(result: any, positions: boolean[] | null): any {
  if (!positions || result?.type !== "table") return result;
  const header: unknown[] = result.content?.header ?? [];
  const data: unknown[][] = result.content?.data ?? [];
  if (!data.length) return result;
  if (header.length !== positions.length) {
    throw new GuardError(
      "RESTRICTED_COLUMN",
      "The query returns repeated column names next to a masked column: give each column its own alias",
      null
    );
  }
  return {
    ...result,
    content: { header, data: data.map((row) => row.map((cell, i) => (positions[i] ? maskValue(cell) : cell))) },
  };
}
