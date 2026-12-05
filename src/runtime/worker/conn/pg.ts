import pg, { PoolConfig } from "pg";
import ConnectorSQL, { ParamsInterface, isConnectionError } from "./connector";
import QueryStream from "pg-query-stream";
import { GuardError, Inspection, collect, explainedStatement, ddlInspection, planColumns, sessionSetInspection, statementBody } from "../guard";
import { pgProjection } from "../mask";

// Leen tablas o archivos a partir de un texto: `*_to_xml*`, `ts_stat`, `dblink*`, lectura de archivos y large objects.
const PG_INDIRECT_READ =
  /\b(?:(?:table|query|cursor|schema|database)_to_xml\w*|ts_stat|dblink\w*|pg_read_(?:binary_)?file|pg_ls_\w+|pg_stat_file|lo_(?:get|export|import|open)|loread)\s*\(/i;

export default class ConnectorPG extends ConnectorSQL {
  private getReplacements(sql: string, replacements: any) {
    let newReplacements: any = [];

    for (let key in replacements) {
      let lookAt = `:${key}`;
      if (sql.includes(lookAt)) {
        newReplacements.push(replacements[key]);
        sql = sql.replaceAll(lookAt, `$${newReplacements.length}`);
      }
    }
    return { sql, replacements: newReplacements };
  }

  async query(sql: string, params: ParamsInterface): Promise<any[]> {
    const initDate = Date.now();
    const prepared = this.getReplacements(sql, params.replacements);

    if (params.type == "SELECT") {
      const rows = await this.withReconnect(sql, params, () => this.stream(sql, prepared, params));
      if (params.context) params.context.timeDb += Date.now() - initDate;
      return rows;
    }

    const result: any = await this.withReconnect(sql, params, () =>
      // Protocolo extendido con reglas (una sola sentencia); sin ellas, como siempre.
      params.single
        ? this.pool.query({ text: prepared.sql, values: prepared.replacements, queryMode: "extended" } as any)
        : this.pool.query(prepared.sql, prepared.replacements)
    );
    if (params.context) {
      params.context.timeDb += Date.now() - initDate;
      params.context.rowsAffected += result.rowCount ?? result.rows?.length ?? 0;
    }
    return result.rows;
  }

  // SELECT por stream para cortar apenas pase los limites de filas/tamano sin cargar todo el resultado.
  private async stream(sql: string, prepared: { sql: string; replacements: any[] }, params: ParamsInterface) {
    const client = await this.pool.connect();
    let finished = false;
    // Si la conexion queda en estado dudoso (stream cortado, socket caido) se descarta en vez de volver al pool.
    let discard = false;
    try {
      // Guard de editores: la consulta (una sola, el stream usa protocolo extendido) no puede escribir.
      if (params.readOnly) await client.query("BEGIN READ ONLY");
      params.onCancelable?.(async () => {
        if (finished) return;
        await this.pool.query("SELECT pg_cancel_backend($1)", [client.processID]);
      });
      return await new Promise<any[]>((resolve, reject) => {
        const stream = client.query(new QueryStream(prepared.sql, prepared.replacements));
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
          const errors = ConnectorSQL.queryHasError(sql, rows.length, size, params.maxMbLimit);
          if (errors) {
            discard = true;
            stream.destroy();
            reject(errors);
          }
        });
        stream.on("end", () => resolve(rows));
        stream.on("error", reject);
      });
    } catch (err) {
      if (isConnectionError(err)) discard = true;
      throw err;
    } finally {
      finished = true;
      if (params.readOnly && !discard) await client.query("ROLLBACK").catch(() => (discard = true));
      client.release(discard || undefined);
    }
  }

  async transaction(statements: string[], expected?: (number | null)[]): Promise<number[]> {
    const client = await this.pool.connect();
    let discard = false;
    try {
      await client.query("BEGIN");
      const affected: number[] = [];
      for (const [i, sql] of statements.entries()) {
        // Protocolo extendido: una sola sentencia por query.
        const res = await client.query({ text: sql.replace(/;\s*$/, ""), queryMode: "extended" } as any);
        const rows = Number(res?.rowCount ?? 0);
        ConnectorSQL.checkAffected(i, rows, expected);
        affected.push(rows);
      }
      await client.query("COMMIT");
      return affected;
    } catch (err) {
      if (isConnectionError(err)) discard = true;
      else await client.query("ROLLBACK").catch(() => (discard = true));
      throw err;
    } finally {
      client.release(discard || undefined);
    }
  }

  async connect() {
    this.status = "connecting";

    let config = this.datasource.config;
    if (config?.database.ssh) {
      await this.createTunnelSSH();
    }

    // IAM: pg pide el password por conexión (función async), así cada una usa un token vigente; TLS con la CA de RDS.
    const iam = this.usesIam;
    let iamToken = iam ? await this.iamToken() : null;
    if (iam) this.refreshIam((token) => (iamToken = token));
    let options: PoolConfig = {
      host: this.host,
      port: this.port,
      user: this.username,
      password: iam ? async () => iamToken ?? (await this.iamToken()) : this.password,
      ...(iam ? { ssl: { ca: ConnectorSQL.rdsCa(), servername: this.datasource.config.database.host } } : {}),
      database: this.database,
      statement_timeout: this.timeout,
      connectionTimeoutMillis: this.connectTimeout,
      max: 10,
      // Conexiones persistentes: 1 siempre abierta (keepalive TCP), el resto se cierra tras 5 min sin uso.
      min: 1,
      idleTimeoutMillis: 5 * 60 * 1000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10 * 1000,
    } as PoolConfig;

    this.pool = new pg.Pool(options);
    // Sin este listener, un cliente inactivo que pierde la conexion (reinicio de la BD) tumba el proceso.
    // pg-pool ya lo saca del pool; la siguiente consulta abre otro.
    this.pool.on("error", (err: any) => console.log("[postgresql] idle client error", err?.message));
    // Zona horaria una vez por conexion (antes un SET extra en cada SELECT). Se encola antes que cualquier consulta.
    const timezone = String(this.timezone || "America/Bogota").replace(/'/g, "''");
    this.pool.on("connect", (client: any) => {
      client.query(`SET TIME ZONE '${timezone}'`).catch(() => {});
    });
    await this.query("SELECT NOW()", { type: "SELECT" });

    this.status = "connected";
  }

  async close() {
    const pool = this.pool;
    this.pool = null;
    await pool?.end().catch(() => {});
    await super.close();
  }

  // EXPLAIN no ejecuta la consulta: el plan trae las tablas reales ("Relation Name", aunque haya alias o vistas) y
  // "ModifyTable" si escribe. Protocolo extendido: una sola sentencia.
  async inspect(sql: string): Promise<Inspection> {
    const explained = explainedStatement(statementBody(sql));
    if (explained !== null) return this.inspect(explained);
    const ddl = ddlInspection(statementBody(sql)) ?? sessionSetInspection(statementBody(sql));
    if (ddl) return ddl;
    const client = await this.pool.connect();
    let broken: Error | undefined;
    try {
      const res = await client.query({
        text: `EXPLAIN (VERBOSE, FORMAT JSON) ${sql.replace(/;\s*$/, "")}`,
        queryMode: "extended",
      });
      const plan = res.rows?.[0]?.["QUERY PLAN"];
      // Funciones que leen una tabla nombrada en un string (`query_to_xml('select … from t')`): el plan no trae esa
      // tabla como "Relation Name", así que restricciones y máscaras no la verían.
      if (PG_INDIRECT_READ.test(JSON.stringify(plan))) {
        throw new GuardError("UNSUPPORTED_STATEMENT", "Query uses a function that reads tables indirectly");
      }
      return {
        tables: collect(plan, "Relation Name"),
        writes: collect(plan, "Node Type").includes("ModifyTable"),
        columns: planColumns(plan),
        ...pgProjection(plan),
      };
    } catch (err: any) {
      if (isConnectionError(err)) {
        broken = err;
        throw err;
      }
      // Error del motor (SQLSTATE: columna inexistente, sintaxis…): la consulta está mal, no bloqueada.
      if (typeof err?.code === "string" && /^[0-9A-Z]{5}$/.test(err.code)) throw err;
      throw new GuardError("UNSUPPORTED_STATEMENT", err?.message || "EXPLAIN failed");
    } finally {
      // `release(err)` destruye el cliente en vez de devolverlo al pool.
      client.release(broken);
    }
  }

  async getSchema() {
    let tables: any = {};

    let sql = `SELECT 
        table_name AS "table",
        column_name AS "column",
        data_type AS "type", 
        column_default AS dflt_value,
        CASE WHEN column_name = 'id' THEN 1 ELSE 0 END AS pk,
        table_schema AS db
      FROM information_schema.columns
      WHERE table_schema NOT IN ('information_schema', 'pg_catalog')
        AND table_schema in ('${this.database}', 'public')
      ORDER BY table_name ASC, ordinal_position ASC`;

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
          `SELECT c.conname AS "constraint", cl.relname AS "table", att.attname AS "column",
            rcl.relname AS "refTable", ratt.attname AS "refColumn"
          FROM pg_constraint c
          JOIN pg_class cl ON cl.oid = c.conrelid
          JOIN pg_namespace n ON n.oid = cl.relnamespace
          JOIN pg_class rcl ON rcl.oid = c.confrelid
          JOIN pg_namespace rn ON rn.oid = rcl.relnamespace
          CROSS JOIN LATERAL unnest(c.conkey, c.confkey) AS k(col, refcol)
          JOIN pg_attribute att ON att.attrelid = c.conrelid AND att.attnum = k.col
          JOIN pg_attribute ratt ON ratt.attrelid = c.confrelid AND ratt.attnum = k.refcol
          WHERE c.contype = 'f' AND n.nspname IN (:db, 'public') AND rn.nspname IN (:db, 'public')`,
          { type: "SELECT", replacements: { db: this.database } }
        );
        ConnectorSQL.withReferences(tables, refs);
      } catch (e) {
        console.log(e);
      }
      // Llave primaria real (la consulta de columnas solo adivina por el nombre `id`).
      try {
        const pks: any[] = await this.query(
          `SELECT cl.relname AS "table", att.attname AS "column"
          FROM pg_index i
          JOIN pg_class cl ON cl.oid = i.indrelid
          JOIN pg_namespace n ON n.oid = cl.relnamespace
          JOIN pg_attribute att ON att.attrelid = i.indrelid AND att.attnum = ANY(i.indkey)
          WHERE i.indisprimary AND n.nspname IN (:db, 'public')`,
          { type: "SELECT", replacements: { db: this.database } }
        );
        if (pks.length) {
          const keys = new Set(pks.map((r) => `${r.table}|${r.column}`));
          for (const t of Object.values(tables) as any[]) {
            for (const c of t.columns) c.pk = keys.has(`${t.name}|${c.name}`) ? 1 : 0;
          }
        }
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
