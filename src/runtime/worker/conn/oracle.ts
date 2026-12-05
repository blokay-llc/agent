import oracledb from "oracledb";
import ConnectorSQL, { ParamsInterface, isConnectionError } from "./connector";
import { GuardError, Inspection, explainedStatement, ddlInspection, statementBody } from "../guard";

const WRITE_OPERATIONS = /^(INSERT|UPDATE|DELETE|MERGE|LOAD|MULTI-TABLE INSERT|CREATE|ALTER|DROP)\b/i;

/**
 * Oracle con `oracledb` en modo thin (JavaScript puro, sin Instant Client). `database` es el service name
 * (`host:port/service`). Los parámetros `:nombre` son binds nativos de Oracle: solo se pasan los que aparecen en el SQL.
 * El guard de editores corre en `SET TRANSACTION READ ONLY`.
 */
export default class ConnectorOracle extends ConnectorSQL {
  private binds(text: string, replacements: any) {
    const out: Record<string, any> = {};
    for (const key in replacements || {}) if (new RegExp(`:${key}\\b`).test(text)) out[key] = replacements[key];
    return out;
  }

  private async withConn<T>(use: (conn: oracledb.Connection) => Promise<T>): Promise<T> {
    const conn = await this.pool.getConnection();
    try {
      return await use(conn);
    } finally {
      await conn.close().catch(() => {});
    }
  }

  async query(text: string, params: ParamsInterface): Promise<any[]> {
    const initDate = Date.now();
    const statement = text.replace(/;\s*$/, "");
    if (params.type == "SELECT") {
      const rows = await this.withReconnect(text, params, () => this.stream(statement, params));
      if (params.context) params.context.timeDb += Date.now() - initDate;
      return rows;
    }
    const result: any = await this.withReconnect(text, params, () =>
      this.withConn((conn) =>
        conn.execute(statement, this.binds(statement, params.replacements), {
          outFormat: oracledb.OUT_FORMAT_OBJECT,
          autoCommit: true,
        })
      )
    );
    if (params.context) {
      params.context.timeDb += Date.now() - initDate;
      params.context.rowsAffected += result.rowsAffected ?? 0;
    }
    return result.rows ?? [];
  }

  private async stream(statement: string, params: ParamsInterface) {
    return this.withConn(async (conn) => {
      let finished = false;
      if (params.readOnly) await conn.execute("SET TRANSACTION READ ONLY");
      try {
        params.onCancelable?.(async () => {
          if (!finished) await conn.break();
        });
        return await new Promise<any[]>((resolve, reject) => {
          const stream = conn.queryStream(statement, this.binds(statement, params.replacements), {
            outFormat: oracledb.OUT_FORMAT_OBJECT,
          });
          const rows: any[] = [];
          let size = 0;
          stream.on("data", (row: any) => {
            const currentSize = ConnectorSQL.getSizeObject(row);
            size += currentSize;
            if (params.context) {
              params.context.useMemory(currentSize);
              params.context.rowsSelected += 1;
            }
            rows.push(row);
            const errors = ConnectorSQL.queryHasError(statement, rows.length, size, params.maxMbLimit);
            if (errors) {
              stream.destroy();
              reject(errors);
            }
          });
          stream.on("end", () => resolve(rows));
          stream.on("error", reject);
        });
      } finally {
        finished = true;
        await conn.rollback().catch(() => {});
      }
    });
  }

  async transaction(statements: string[], expected?: (number | null)[]): Promise<number[]> {
    return this.withConn(async (conn) => {
      try {
        const affected: number[] = [];
        for (const [i, statement] of statements.entries()) {
          const res = await conn.execute(statement.replace(/;\s*$/, ""), {}, { autoCommit: false });
          const rows = Number(res.rowsAffected ?? 0);
          ConnectorSQL.checkAffected(i, rows, expected);
          affected.push(rows);
        }
        await conn.commit();
        return affected;
      } catch (err) {
        await conn.rollback().catch(() => {});
        throw err;
      }
    });
  }

  async connect() {
    this.status = "connecting";
    const db = this.datasource.config.database;
    if (db.ssh) await this.createTunnelSSH();

    this.pool = await oracledb.createPool({
      user: this.username,
      password: this.password,
      connectString: `${this.host}:${Number(this.port) || 1521}/${this.database}`,
      poolMin: 1,
      poolMax: 10,
      poolTimeout: 5 * 60,
      // Tope por llamada (ms); el de conexión lo pone el connect timeout del driver.
      connectTimeout: Math.ceil(this.connectTimeout / 1000),
    } as any);
    await this.withConn(async (conn) => {
      conn.callTimeout = this.timeout;
      const timezone = String(this.timezone || "America/Bogota").replace(/'/g, "''");
      await conn.execute(`ALTER SESSION SET TIME_ZONE = '${timezone}'`).catch(() => {});
      await conn.execute("SELECT 1 FROM DUAL");
    });
    this.status = "connected";
  }

  async close() {
    const pool = this.pool;
    this.pool = null;
    await pool?.close(0).catch(() => {});
    await super.close();
  }

  // EXPLAIN PLAN guarda el plan estimado en PLAN_TABLE sin ejecutar la consulta. Los índices se resuelven a su
  // tabla (un acceso solo por índice no nombra la tabla). Columnas: no se pueden saber (null → si la tabla tiene
  // columnas restringidas o enmascaradas, la consulta se rechaza).
  async inspect(text: string): Promise<Inspection> {
    const explained = explainedStatement(statementBody(text));
    if (explained !== null) return this.inspect(explained);
    const ddl = ddlInspection(statementBody(text));
    if (ddl) return ddl;
    return this.withConn(async (conn) => {
      const id = `bk${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      try {
        await conn.execute(`EXPLAIN PLAN SET STATEMENT_ID = '${id}' FOR ${text.replace(/;\s*$/, "")}`);
        const res: any = await conn.execute(
          `SELECT p.operation, p.object_name, p.object_type, p.object_owner,
            (SELECT i.table_name FROM all_indexes i WHERE i.owner = p.object_owner AND i.index_name = p.object_name)
              AS index_table
          FROM plan_table p WHERE p.statement_id = :id`,
          { id },
          { outFormat: oracledb.OUT_FORMAT_OBJECT }
        );
        const rows: any[] = res.rows ?? [];
        const tables = new Set<string>();
        for (const r of rows) {
          const type = String(r.OBJECT_TYPE || "").toUpperCase();
          if (type.startsWith("TABLE") || type.startsWith("VIEW") || type.startsWith("MAT_VIEW")) {
            if (r.OBJECT_NAME) tables.add(String(r.OBJECT_NAME));
          } else if (type.startsWith("INDEX") && r.INDEX_TABLE) {
            tables.add(String(r.INDEX_TABLE));
          }
        }
        const writes = rows.some((r) => WRITE_OPERATIONS.test(String(r.OPERATION || "")));
        return { tables: [...tables], writes, columns: null, projection: null, indirect: null };
      } catch (err: any) {
        // Error del motor (ORA-xxxxx: columna inexistente, sintaxis…): la consulta está mal, no bloqueada.
        if (isConnectionError(err) || typeof err?.errorNum === "number") throw err;
        throw new GuardError("UNSUPPORTED_STATEMENT", err?.message || "EXPLAIN PLAN failed");
      } finally {
        await conn.rollback().catch(() => {});
      }
    });
  }

  async getSchema() {
    const tables: Record<string, { name: string; columns: any[] }> = {};
    try {
      const rows: any[] = await this.query(
        `SELECT table_name AS "table", column_name AS "column", data_type AS "type"
        FROM user_tab_columns ORDER BY table_name, column_id`,
        { type: "SELECT" }
      );
      for (const r of rows) {
        if (!tables[r.table]) tables[r.table] = { name: r.table, columns: [] };
        tables[r.table].columns.push({ type: r.type, name: r.column, pk: 0, unsaved: false, exist: true });
      }
      try {
        const pks: any[] = await this.query(
          `SELECT cc.table_name AS "table", cc.column_name AS "column"
          FROM user_constraints c JOIN user_cons_columns cc ON cc.constraint_name = c.constraint_name
          WHERE c.constraint_type = 'P'`,
          { type: "SELECT" }
        );
        const keys = new Set(pks.map((r) => `${r.table}|${r.column}`));
        for (const t of Object.values(tables)) for (const c of t.columns) c.pk = keys.has(`${t.name}|${c.name}`) ? 1 : 0;
      } catch (e) {
        console.log(e);
      }
      try {
        const refs: any[] = await this.query(
          `SELECT c.constraint_name AS "constraint", cc.table_name AS "table", cc.column_name AS "column",
            rc.table_name AS "refTable", rc.column_name AS "refColumn"
          FROM user_constraints c
          JOIN user_cons_columns cc ON cc.constraint_name = c.constraint_name
          JOIN user_cons_columns rc ON rc.constraint_name = c.r_constraint_name AND rc.position = cc.position
          WHERE c.constraint_type = 'R'`,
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
