import sql from "mssql";
import ConnectorSQL, { ParamsInterface, isConnectionError } from "./connector";
import { ColumnRef, GuardError, Inspection, explainedStatement, ddlInspection, statementBody } from "../guard";

// `[dbo].[users]` / `"users"` → users (sin esquema ni comillas).
const unquote = (name: string) => name.replace(/^\[|\]$/g, "").replace(/^"|"$/g, "");

// Tablas, columnas y si escribe, desde un plan de SHOWPLAN_XML (no ejecuta la consulta). Las tablas temporales
// (#t) y las de trabajo del motor no cuentan.
export function showplanInspection(xml: string): Inspection {
  const tables = new Set<string>();
  for (const m of xml.matchAll(/<Object\b[^>]*\bTable="([^"]+)"/g)) {
    const table = unquote(m[1]);
    if (!table.startsWith("#")) tables.add(table);
  }
  const columns: ColumnRef[] = [];
  for (const m of xml.matchAll(/<ColumnReference\b([^>]*)\/?>/g)) {
    const table = /\bTable="([^"]+)"/.exec(m[1])?.[1];
    const column = /\bColumn="([^"]+)"/.exec(m[1])?.[1];
    if (table && column && !unquote(table).startsWith("#")) columns.push({ table: unquote(table), column: unquote(column) });
  }
  const types = [...xml.matchAll(/\bStatementType="([^"]+)"/g)].map((m) => m[1].toUpperCase());
  // Cualquier sentencia que no sea un SELECT simple escribe (INSERT/UPDATE/DELETE/MERGE, SELECT INTO, DDL...).
  const writes =
    types.some((t) => !/^SELECT( WITHOUT QUERY)?$/.test(t)) ||
    /PhysicalOp="[^"]*(Insert|Update|Delete|Merge)"/.test(xml);
  return { tables: [...tables], writes, columns, projection: null, indirect: null };
}

/**
 * SQL Server (incluye Azure SQL) con el driver `mssql` (tedious, JavaScript puro). Parámetros `:nombre` → `@nombre`.
 * SELECT por stream con los mismos topes de filas y tamaño que los otros motores; el guard de editores corre en una
 * transacción que siempre se revierte (SQL Server no tiene transacciones de solo lectura).
 */
export default class ConnectorMSSQL extends ConnectorSQL {
  private prepare(text: string, replacements: any, request: sql.Request) {
    let out = text;
    for (const key in replacements || {}) {
      const pattern = new RegExp(`:${key}\\b`, "g");
      if (!pattern.test(out)) continue;
      out = out.replace(pattern, `@${key}`);
      request.input(key, replacements[key]);
    }
    return out;
  }

  async query(text: string, params: ParamsInterface): Promise<any[]> {
    const initDate = Date.now();
    if (params.type == "SELECT") {
      const rows = await this.withReconnect(text, params, () => this.stream(text, params));
      if (params.context) params.context.timeDb += Date.now() - initDate;
      return rows;
    }
    const result: any = await this.withReconnect(text, params, async () => {
      const request = this.pool.request();
      return request.query(this.prepare(text, params.replacements, request));
    });
    if (params.context) {
      params.context.timeDb += Date.now() - initDate;
      params.context.rowsAffected += (result.rowsAffected || []).reduce((a: number, b: number) => a + b, 0);
    }
    return result.recordset ?? [];
  }

  private async stream(text: string, params: ParamsInterface) {
    // Guard de editores: dentro de una transacción que se revierte al final, pase lo que pase.
    const tx: sql.Transaction | null = params.readOnly ? new sql.Transaction(this.pool) : null;
    if (tx) await tx.begin();
    const request = tx ? new sql.Request(tx) : this.pool.request();
    let finished = false;
    try {
      params.onCancelable?.(async () => {
        if (!finished) request.cancel();
      });
      request.stream = true;
      const prepared = this.prepare(text, params.replacements, request);
      return await new Promise<any[]>((resolve, reject) => {
        const rows: any[] = [];
        let size = 0;
        let failed = false;
        request.on("row", (row: any) => {
          if (failed) return;
          const currentSize = ConnectorSQL.getSizeObject(row);
          size += currentSize;
          if (params.context) {
            params.context.useMemory(currentSize);
            params.context.rowsSelected += 1;
          }
          rows.push(row);
          const errors = ConnectorSQL.queryHasError(text, rows.length, size, params.maxMbLimit);
          if (errors) {
            failed = true;
            request.cancel();
            reject(errors);
          }
        });
        request.on("error", (err: any) => !failed && reject(err));
        request.on("done", () => !failed && resolve(rows));
        request.query(prepared);
      });
    } finally {
      finished = true;
      if (tx) await tx.rollback().catch(() => {});
    }
  }

  async transaction(statements: string[], expected?: (number | null)[]): Promise<number[]> {
    const tx = new sql.Transaction(this.pool);
    await tx.begin();
    try {
      const affected: number[] = [];
      for (const [i, statement] of statements.entries()) {
        const res = await new sql.Request(tx).query(statement.replace(/;\s*$/, ""));
        const rows = (res.rowsAffected || []).reduce((a: number, b: number) => a + b, 0);
        ConnectorSQL.checkAffected(i, rows, expected);
        affected.push(rows);
      }
      await tx.commit();
      return affected;
    } catch (err) {
      await tx.rollback().catch(() => {});
      throw err;
    }
  }

  async connect() {
    this.status = "connecting";
    const db = this.datasource.config.database;
    if (db.ssh) await this.createTunnelSSH();

    this.pool = new sql.ConnectionPool({
      server: this.host,
      port: Number(this.port) || 1433,
      user: this.username,
      password: this.password,
      database: this.database,
      requestTimeout: this.timeout,
      connectionTimeout: this.connectTimeout,
      pool: { max: 10, min: 1, idleTimeoutMillis: 5 * 60 * 1000 },
      options: {
        // Azure SQL exige cifrado; en servidores propios suele haber certificado autofirmado.
        encrypt: db.encrypt !== false,
        trustServerCertificate: db.trustServerCertificate !== false,
      },
    });
    this.pool.on("error", (err: any) => console.log("[mssql] pool error", err?.message));
    await this.pool.connect();
    await this.query("SELECT 1 AS ok", { type: "SELECT" });
    this.status = "connected";
  }

  async close() {
    const pool = this.pool;
    this.pool = null;
    await pool?.close().catch(() => {});
    await super.close();
  }

  // SHOWPLAN_XML devuelve el plan estimado sin ejecutar la consulta. Va en una conexión fija (transacción) porque
  // el SET aplica a la sesión, y se revierte al final.
  async inspect(text: string): Promise<Inspection> {
    const explained = explainedStatement(statementBody(text));
    if (explained !== null) return this.inspect(explained);
    const ddl = ddlInspection(statementBody(text));
    if (ddl) return ddl;
    const tx = new sql.Transaction(this.pool);
    await tx.begin();
    try {
      await new sql.Request(tx).batch("SET SHOWPLAN_XML ON");
      const res: any = await new sql.Request(tx).batch(text.replace(/;\s*$/, ""));
      await new sql.Request(tx).batch("SET SHOWPLAN_XML OFF").catch(() => {});
      const sets: any[] = res.recordsets?.length ? res.recordsets : [res.recordset ?? []];
      const xml = sets
        .flat()
        .map((row: any) => String(Object.values(row ?? {})[0] ?? ""))
        .join("\n");
      if (!xml.includes("<ShowPlanXML")) throw new Error("No plan");
      return showplanInspection(xml);
    } catch (err: any) {
      // Error del motor (`number`: columna inexistente, sintaxis…): la consulta está mal, no bloqueada.
      if (err instanceof GuardError || isConnectionError(err) || typeof err?.number === "number") throw err;
      throw new GuardError("UNSUPPORTED_STATEMENT", err?.message || "SHOWPLAN failed");
    } finally {
      await tx.rollback().catch(() => {});
    }
  }

  async getSchema() {
    const tables: Record<string, { name: string; columns: any[] }> = {};
    try {
      const rows: any[] = await this.query(
        `SELECT c.TABLE_NAME AS [table], c.COLUMN_NAME AS [column], c.DATA_TYPE AS [type],
          c.COLUMN_DEFAULT AS dflt_value
        FROM INFORMATION_SCHEMA.COLUMNS c
        JOIN INFORMATION_SCHEMA.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
        WHERE t.TABLE_TYPE IN ('BASE TABLE', 'VIEW') AND c.TABLE_SCHEMA NOT IN ('sys', 'INFORMATION_SCHEMA')
        ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION`,
        { type: "SELECT" }
      );
      for (const r of rows) {
        if (!tables[r.table]) tables[r.table] = { name: r.table, columns: [] };
        tables[r.table].columns.push({
          type: r.type,
          name: r.column,
          pk: 0,
          default: r.dflt_value,
          unsaved: false,
          exist: true,
        });
      }
      try {
        const pks: any[] = await this.query(
          `SELECT k.TABLE_NAME AS [table], k.COLUMN_NAME AS [column]
          FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
          JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE k
            ON k.CONSTRAINT_NAME = tc.CONSTRAINT_NAME AND k.TABLE_SCHEMA = tc.TABLE_SCHEMA
          WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY'`,
          { type: "SELECT" }
        );
        const keys = new Set(pks.map((r) => `${r.table}|${r.column}`));
        for (const t of Object.values(tables)) for (const c of t.columns) c.pk = keys.has(`${t.name}|${c.name}`) ? 1 : 0;
      } catch (e) {
        console.log(e);
      }
      try {
        const refs: any[] = await this.query(
          `SELECT fk.name AS [constraint], tp.name AS [table], cp.name AS [column],
            tr.name AS refTable, cr.name AS refColumn
          FROM sys.foreign_key_columns fkc
          JOIN sys.foreign_keys fk ON fk.object_id = fkc.constraint_object_id
          JOIN sys.tables tp ON tp.object_id = fkc.parent_object_id
          JOIN sys.columns cp ON cp.object_id = fkc.parent_object_id AND cp.column_id = fkc.parent_column_id
          JOIN sys.tables tr ON tr.object_id = fkc.referenced_object_id
          JOIN sys.columns cr ON cr.object_id = fkc.referenced_object_id AND cr.column_id = fkc.referenced_column_id`,
          { type: "SELECT" }
        );
        ConnectorSQL.withReferences(tables, refs);
      } catch (e) {
        console.log(e);
      }
      return { tables: Object.values(tables) };
    } catch (e) {
      if (isConnectionError(e)) throw e;
      console.log(e);
      return { tables: [] };
    }
  }
}
