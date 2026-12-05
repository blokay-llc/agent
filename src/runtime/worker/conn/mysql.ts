import mysql2, { PoolOptions, Pool } from "mysql2/promise";
import ConnectorSQL, { ParamsInterface, isConnectionError } from "./connector";
import {
  GuardError,
  Inspection,
  bareName,
  ddlInspection,
  sessionSetInspection,
  explainedStatement,
  collect,
  hasFlag,
  qualifiedTables,
  qualifiedColumns,
  statementBody,
} from "../guard";
import { mysqlProjection } from "../mask";

// SHOW/DESCRIBE que el guard acepta: los de una tabla concreta (estructura del explorador).
const TABLE_SHOW =
  /^(?:SHOW\s+(?:CREATE\s+TABLE|(?:FULL\s+)?(?:COLUMNS|FIELDS)\s+(?:FROM|IN)|(?:INDEX|INDEXES|KEYS)\s+(?:FROM|IN))|DESCRIBE|DESC|EXPLAIN)\s+([`"\w$.]+)$/i;

export default class ConnectorMySQL extends ConnectorSQL {
  public pool: Pool | null = null;
  // Sin multipleStatements: para el guard ("SELECT 1; DELETE ..." no puede colarse tras un EXPLAIN).
  private singlePool: Pool | null = null;
  // Token IAM vigente (autenticación IAM de RDS); lo usa el plugin de auth de las conexiones nuevas.
  private iamPassword: string | null = null;
  private replaceNamedParams(query: string, params: any) {
    if (Array.isArray(params)) {
      return { sql: query, values: params };
    }
    const values: any[] = [];
    const regex = /:([a-zA-Z_]\w*)/g;

    const newQuery = query.replace(regex, (_, key) => {
      if (typeof params[key] !== "undefined") {
        values.push(params[key]);
        return "?";
      }
      return _;
    });

    return { sql: newQuery, values };
  }

  async query(sql: string, params: ParamsInterface): Promise<any[] | any> {
    if (!this.pool) {
      throw new Error("Database connection not established");
    }
    const initDate = Date.now();
    const result: any = await this.withReconnect(sql, params, () => this.run(sql, params));
    const rows = result?.[0];

    if (params.context) {
      params.context.timeDb += Date.now() - initDate;
      if (params.type == "SELECT") params.context.rowsSelected += rows?.length || 0;
      else params.context.rowsAffected += rows?.affectedRows ?? rows?.length ?? 0;
    }
    return rows;
  }

  private async run(sql: string, params: ParamsInterface): Promise<any> {
    const pool = this.pool!;
    const prepared = this.replaceNamedParams(
      params.readOnly ? sql.replace(/;\s*$/, "") : sql,
      params.replacements || {}
    );
    if (params.type != "SELECT") return pool.execute(prepared);
    if (!params.onCancelable && !params.readOnly) return (params.single ? this.single() : pool).query(prepared);

    // Conexion propia para conocer su threadId y poder hacer KILL QUERY desde otra.
    const conn = await (params.readOnly || params.single ? this.single() : pool).getConnection();
    const threadId = conn.threadId;
    let finished = false;
    let killed = false;
    params.onCancelable?.(async () => {
      if (finished || !this.pool) return;
      killed = true;
      await this.pool.query("KILL QUERY ?", [threadId]);
    });
    let broken = false;
    try {
      if (params.readOnly) await conn.query("START TRANSACTION READ ONLY");
      if (!params.onProgress) return await conn.query(prepared);
      // Por la conexion base de mysql2: su Query lleva el indice del result set en curso (uno por sentencia), y con
      // eso se ve en que sentencia va un script de varias.
      return await new Promise((resolve, reject) => {
        const query = (conn as any).connection.query(prepared, (err: unknown, rows: unknown, fields: unknown) =>
          err ? reject(err) : resolve([rows, fields])
        );
        params.onProgress?.(() => Number(query?._resultIndex) || 0);
      });
    } catch (err) {
      broken = isConnectionError(err);
      throw err;
    } finally {
      finished = true;
      if (params.readOnly && !killed && !broken) await conn.query("ROLLBACK").catch(() => {});
      // Tras un KILL no se reutiliza la conexion: evita que un KILL tardio corte otra consulta.
      if (killed || broken) conn.destroy();
      else conn.release();
    }
  }

  async transaction(statements: string[], expected?: (number | null)[]): Promise<number[]> {
    if (!this.pool) throw new Error("Database connection not established");
    // Sin multipleStatements: cada sentencia va sola.
    const conn = await this.single().getConnection();
    let broken = false;
    try {
      await conn.beginTransaction();
      const affected: number[] = [];
      for (const [i, sql] of statements.entries()) {
        const [res]: any = await conn.query(sql.replace(/;\s*$/, ""));
        const rows = Number(res?.affectedRows ?? 0);
        ConnectorSQL.checkAffected(i, rows, expected);
        affected.push(rows);
      }
      await conn.commit();
      return affected;
    } catch (err) {
      broken = isConnectionError(err);
      if (!broken) await conn.rollback().catch(() => (broken = true));
      throw err;
    } finally {
      if (broken) conn.destroy();
      else conn.release();
    }
  }

  async connect() {
    this.status = "connecting";
    let config = this.datasource.config;
    if (config?.database.ssh) {
      await this.createTunnelSSH();
    }

    // IAM: el password es un token de RDS (se renueva abajo) y va por TLS con la CA de RDS.
    const iam = this.usesIam;
    const password = iam ? await this.iamToken() : this.password;
    let options: PoolOptions = {
      host: this.host,
      port: this.port,
      user: this.username,
      password,
      ...(iam
        ? {
            // `servername`: el host real aunque se llegue por un túnel SSH (validación del certificado).
            ssl: { ca: ConnectorSQL.rdsCa(), servername: this.datasource.config.database.host } as any,
            // RDS pide el token en claro (por eso exige TLS).
            authPlugins: { mysql_clear_password: () => () => Buffer.from(`${this.iamPassword ?? password}\0`) },
          }
        : {}),
      database: this.database,
      connectTimeout: this.connectTimeout,
      timezone: this.timezone || "-05:00",
      dateStrings: true,
      multipleStatements: true,
      connectionLimit: 10,
      // Conexiones persistentes: 2 quedan abiertas (keepalive TCP evita que un NAT/firewall las corte en silencio);
      // las demas se cierran tras 5 min sin uso. Una conexion que la BD cierra sale sola del pool.
      maxIdle: 2,
      idleTimeout: 5 * 60 * 1000,
      enableKeepAlive: true,
      keepAliveInitialDelay: 10 * 1000,
      // mysql2 guarda hasta 16000 statements preparados por conexion por defecto.
      maxPreparedStatements: 100,
    };

    this.pool = mysql2.createPool(options);
    this.singleOptions = { ...options, multipleStatements: false, connectionLimit: 3, maxIdle: 1 };
    if (iam) {
      this.iamPassword = password;
      this.refreshIam((token) => {
        this.iamPassword = token;
        for (const pool of [this.pool, this.singlePool] as any[]) {
          if (pool?.config?.connectionConfig) pool.config.connectionConfig.password = token;
        }
        if (this.singleOptions) this.singleOptions.password = token;
      });
    }
    await this.query("SELECT NOW()", { type: "SELECT" });
    this.status = "connected";
  }

  async close() {
    const pools = [this.pool, this.singlePool];
    this.pool = null;
    this.singlePool = null;
    await Promise.all(pools.map((p) => p?.end().catch(() => {})));
    await super.close();
  }

  private singleOptions: PoolOptions | null = null;

  private single(): Pool {
    if (!this.singlePool) {
      if (!this.singleOptions) throw new Error("Database connection not established");
      this.singlePool = mysql2.createPool(this.singleOptions);
    }
    return this.singlePool;
  }

  // EXPLAIN no ejecuta la consulta. Las tablas reales salen de la consulta expandida (SHOW WARNINGS, nota 1003),
  // que resuelve alias y vistas; se suman las del plan. Si no se puede saber, se rechaza.
  async inspect(sql: string): Promise<Inspection> {
    const body = statementBody(sql);
    const explained = explainedStatement(body);
    if (explained !== null) return this.inspect(explained);
    const ddl = ddlInspection(body) ?? sessionSetInspection(body);
    if (ddl) return ddl;
    if (/\binto\s+(?:outfile|dumpfile)\b/i.test(body)) return { tables: [], writes: true };
    const show = TABLE_SHOW.exec(body);
    // SHOW CREATE TABLE / COLUMNS / INDEX: estructura, sin datos de columnas.
    if (show) return { tables: [bareName(show[1])], writes: false, columns: [], projection: [], indirect: [] };

    const conn = await this.single().getConnection();
    let broken = false;
    try {
      const plan = await this.explain(conn, `EXPLAIN FORMAT=JSON ${sql.replace(/;\s*$/, "")}`);
      const writes = hasFlag(plan.json, ["update", "delete", "insert"]);
      let expanded: string | null | undefined = plan.note;
      if (!expanded) {
        // MariaDB solo da la consulta expandida con EXPLAIN EXTENDED.
        expanded = (await this.explain(conn, `EXPLAIN EXTENDED ${sql.replace(/;\s*$/, "")}`).catch(() => null))
          ?.note;
      }
      const planTables = collect(plan.json, "table_name").filter((t) => !t.startsWith("<"));
      if (!expanded && planTables.length && !writes) {
        throw new GuardError("UNSUPPORTED_STATEMENT", "Could not resolve the tables used by the query");
      }
      return {
        tables: [...qualifiedTables(expanded || ""), ...planTables],
        writes,
        columns: expanded ? qualifiedColumns(expanded) : planTables.length ? null : [],
        ...(expanded ? mysqlProjection(expanded) : { projection: null, indirect: null }),
      };
    } catch (err: any) {
      if (err instanceof GuardError) throw err;
      // Conexion muerta: no se devuelve al pool (la siguiente consulta la volveria a tomar).
      if (isConnectionError(err)) {
        broken = true;
        throw err;
      }
      // Error del motor (columna inexistente, sintaxis…): la consulta está mal, no bloqueada. No se ejecuta igual.
      if (err?.sqlMessage) throw err;
      throw new GuardError("UNSUPPORTED_STATEMENT", err?.sqlMessage || err?.message || "EXPLAIN failed");
    } finally {
      if (broken) conn.destroy();
      else conn.release();
    }
  }

  private async explain(conn: any, sql: string) {
    const [rows]: any = await conn.query(sql);
    let json: unknown = null;
    const raw = rows?.[0]?.EXPLAIN;
    if (typeof raw === "string") {
      try {
        json = JSON.parse(raw);
      } catch {
        json = null;
      }
    } else if (Array.isArray(rows)) {
      json = rows.map((row: any) => ({ table_name: row?.table }));
    }
    const [warnings]: any = await conn.query("SHOW WARNINGS");
    const note = (warnings || []).find((w: any) => Number(w?.Code) === 1003)?.Message as string | undefined;
    return { json, note: note || null };
  }

  async getSchema() {
    let tables: any = {};

    // En el orden real de la tabla (ORDINAL_POSITION); la PK es la del motor, no la columna "id".
    let sql = `select \`TABLE_NAME\` as "table",
    \`COLUMN_NAME\` as "column",
    DATA_TYPE as \`type\`,
    COLUMN_DEFAULT as dflt_value,
    IF(COLUMN_KEY = "PRI", 1, 0) as pk,
    \`TABLE_SCHEMA\` AS db

    from information_schema.COLUMNS
    where TABLE_SCHEMA NOT IN ("information_schema", "MYSQL", "performance_schema")
    and \`TABLE_SCHEMA\` = '${this.database}'
    order by TABLE_NAME ASC, ORDINAL_POSITION ASC`;

    let result: any = [];
    try {
      result = await this.query(sql, { type: "SELECT" });

      result.forEach((r: any) => {
        if (!tables[r.table]) {
          tables[r.table] = { columns: [], name: r.table };
        }
        tables[r.table].columns.push({
          type: r.type,
          name: r.column,
          pk: r.pk,
          default: r.dflt_value,
          unsaved: false,
          exist: true,
        });
      });
      try {
        const refs: any[] = await this.query(
          `SELECT CONSTRAINT_NAME AS \`constraint\`, TABLE_NAME AS \`table\`, COLUMN_NAME AS \`column\`,
            REFERENCED_TABLE_NAME AS refTable, REFERENCED_COLUMN_NAME AS refColumn
          FROM information_schema.KEY_COLUMN_USAGE
          WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME IS NOT NULL`,
          { type: "SELECT", replacements: [this.database, this.database] }
        );
        ConnectorSQL.withReferences(tables, refs);
      } catch (e) {
        console.log(e);
      }
      return { tables: Object.values(tables) };
    } catch (e) {
      console.log(e);
      return { tables: [] };
    }
  }
}
