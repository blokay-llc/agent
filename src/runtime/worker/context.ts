import ivm from "isolated-vm";
import { uuidv4 } from "../helpers/functions";
import { createException } from "../helpers/errors";
import { BlockLog } from "../helpers/logs";
import { safeFetch } from "../helpers/safe-fetch";
import { QueryReplacements, IBlock } from "./types/types";
import { getConnection, DatasourceInterface } from "./connection";
import type { IsolateRuntime } from "./runtime";
import { BlockedOperationError, assertOperations } from "./operations";
import { AgentRuleError, assertAgentTables, assertInspection, assertSqlText, hasRules, inlineForInspection, maskRows } from "./agent-rules";

export { createException };

let debug = process.env.NODE_ENV == "development";
interface UtilsRes {
  [key: string]: string;
}
export interface IInitContext {
  session?: any | null;
  form?: any;
  datasources: DatasourceInterface[];
  utils: UtilsRes;
  ipAddress: string;
}

export interface IStatsContext {
  rowsSelected: number;
  rowsAffected: number;
  timeDb: number;
  cpuTime: number;
  cpuWallTime: number;
}

type QueryType = "SELECT" | "INSERT" | "DELETE" | "UPDATE";

/**
 * Traza de una consulta del bloque para la auditoria del backend (`query_audit_logs`). `blocked`: la rechazo una
 * regla (operacion bloqueada, datasource sin conexion para este canal/entorno) antes de llegar a la BD.
 */
export interface QueryTrace {
  sql: string;
  type: QueryType;
  datasourceId: number | null;
  ms: number;
  rows: number | null;
  status: "ok" | "error" | "blocked";
  reason: string | null;
  error: string | null;
  at: number;
}

// Tope por ejecucion: un bloque que hace miles de consultas en un bucle no infla la respuesta ni la auditoria.
const MAX_TRACES = 100;
const MAX_TRACE_SQL = 10_000;
const BLOCKED_NAMES = new Set(["BLOCKED_OPERATION", "SANDBOX_NOT_CONFIGURED", "AGENT_BLOCKED_TABLE"]);

export class ExecutionContext {
  public readonly id: string = uuidv4();
  private context: ivm.Context | null = null;
  private timeout: number = 300;
  public ipAddress: string = "";
  public memoryRequest: number = 0;
  public rowsSelected: number = 0;
  public rowsAffected: number = 0;
  public timeDb: number = 0;
  public startTime: number = 0;
  public cpuTime: number = 0;
  public cpuWallTime: number = 0;
  public extra1: string | number | null = null;
  private readonly log: BlockLog;
  private datasources: DatasourceInterface[] = [];
  private defaultDatasource: DatasourceInterface | null = null;
  private form: any = {};
  public readonly queries: QueryTrace[] = [];
  public droppedQueries = 0;

  constructor(
    private readonly runtime: IsolateRuntime,
    public block: IBlock
  ) {
    this.log = new BlockLog(block?.id || "no-block");
  }

  public setTimeout(timeout: number) {
    this.timeout = timeout;
  }

  public useMemory(memory: number) {
    this.memoryRequest += memory * 2;
  }

  public getStats(): IStatsContext {
    return {
      rowsSelected: this.rowsSelected,
      rowsAffected: this.rowsAffected,
      timeDb: this.timeDb,
      cpuTime: this.cpuTime,
      cpuWallTime: this.cpuWallTime,
    };
  }

  public console = {
    log: (...data: any[]) => this.log.write("log", data),
    warn: (...data: any[]) => this.log.write("warn", data),
    error: (...data: any[]) => this.log.write("error", data),
  };

  private getDatasource(sql: string) {
    const datasource = this.defaultDatasource || this.datasources[0];
    if (!datasource) {
      throw {
        name: "DATASOURCE_NOT_FOUND",
        message: `No datasource found for ${sql}`,
      };
    }
    if (datasource.unavailable) {
      throw { name: "SANDBOX_NOT_CONFIGURED", message: datasource.unavailable };
    }
    return datasource;
  }

  private wrapError = async (fn: () => Promise<any>) => {
    try {
      return await fn();
    } catch (err: any) {
      this.console.error(err?.message, err?.description);
      return createException(err?.name, err?.message, "");
    }
  };

  // Corre la consulta y deja su traza (tambien si falla o la bloquea una regla).
  private traced = async (type: QueryType, sql: string, replacements: QueryReplacements) => {
    const started = Date.now();
    let datasourceId: number | null = null;
    const trace = (t: Pick<QueryTrace, "rows" | "status" | "reason" | "error">) => {
      if (this.queries.length >= MAX_TRACES) {
        this.droppedQueries++;
        return;
      }
      const text = String(sql ?? "");
      this.queries.push({
        sql: text.length > MAX_TRACE_SQL ? text.slice(0, MAX_TRACE_SQL) : text,
        type,
        datasourceId,
        ms: Date.now() - started,
        at: started,
        ...t,
      });
    };
    try {
      // Solo texto: un objeto (`{ text }`) llegaría al driver sin pasar por las operaciones ni las reglas.
      assertSqlText(sql);
      const datasource = this.getDatasource(sql);
      datasourceId = Number((datasource as any).id) || null;
      assertOperations(sql, datasource);
      const conn = await getConnection(datasource);
      // Reglas locales del agent.yaml (tablas bloqueadas y columnas enmascaradas): texto y luego EXPLAIN.
      const rules = (datasource as any).agentRules;
      let positions: boolean[] | null = null;
      if (hasRules(rules)) {
        assertAgentTables(sql, rules);
        positions = assertInspection(await conn.inspectWithReconnect(inlineForInspection(sql, replacements)), rules);
      }
      const raw = await conn.query(sql, { replacements, type, context: this, single: hasRules(rules) });
      const rows = maskRows(raw, positions);
      const count = Array.isArray(rows) ? rows.length : Number((rows as any)?.affectedRows);
      trace({ rows: Number.isFinite(count) ? count : null, status: "ok", reason: null, error: null });
      return rows;
    } catch (err: any) {
      const blocked = err instanceof BlockedOperationError || err instanceof AgentRuleError || BLOCKED_NAMES.has(err?.name);
      trace({
        rows: null,
        status: blocked ? "blocked" : "error",
        reason: err?.name ? String(err.name) : null,
        error: String(err?.sqlMessage || err?.message || "Unexpected Error").slice(0, 2000),
      });
      throw err;
    }
  };

  private runQuery = (type: QueryType) => (sql: string, replacements: QueryReplacements = {}) =>
    this.wrapError(() => this.traced(type, sql, replacements));

  private find = (sql: string, replacements: QueryReplacements = {}) =>
    this.wrapError(async () => {
      const rows: any = await this.traced("SELECT", sql, replacements);
      return rows && rows.length > 0 ? rows[0] : null;
    });

  private setDatasource = (datasourceName: string) => {
    const datasource = this.datasources.find((d: any) => d.name == datasourceName);
    if (!datasource) {
      return createException(`No datasource named ${datasourceName}`);
    }
    if (datasource.unavailable) {
      return createException("SANDBOX_NOT_CONFIGURED", datasource.unavailable);
    }
    this.defaultDatasource = datasource;
    return true;
  };

  private getFile = (file: string, parser: string = "text") =>
    this.wrapError(async () => {
      parser = parser.toLocaleLowerCase();
      let url = this.form[file];
      if (!url && file.includes("http")) {
        url = file;
      }

      const res = await safeFetch(url);
      const buffer = await res.blob();
      let content = null;

      const ext = url.split(/[#?]/)[0].split(".").pop().trim();

      if (parser === "csv") {
        const text = await buffer.text();
        content = text.split(/\r\n|\n|\r/).map((row) => row.split(";"));
      }

      return { fileName: "", ext, buffer, content };
    });

  private fetch = (endpoint: string, opts = {}) =>
    this.wrapError(async () => {
      const response = await safeFetch(endpoint, opts);
      return await response.json();
    });

  public async initialize(props: IInitContext) {
    this.ipAddress = props.ipAddress;
    this.extra1 = props.session?.extra1;
    this.datasources = props.datasources || [];
    this.form = props.form || {};
    this.context = await this.runtime.isolate.createContext();

    const utilsScript = this.runtime.utilsScript(props.utils);
    const utils = utilsScript ? await utilsScript.run(this.context, { reference: true }) : null;
    const setup: ivm.Reference = await this.runtime.bootstrapScript.run(this.context, { reference: true });
    try {
      const ref = (fn: Function) => new ivm.Reference(fn);
      await setup.apply(undefined, [
        ref(this.console.log),
        ref(this.console.warn),
        ref(this.console.error),
        ref(this.runQuery("SELECT")),
        ref(this.find),
        ref(this.runQuery("INSERT")),
        ref(this.runQuery("DELETE")),
        ref(this.runQuery("UPDATE")),
        ref(this.setDatasource),
        ref(this.getFile),
        ref(this.fetch),
        new ivm.Callback((str: string) => btoa(str)),
        new ivm.ExternalCopy(props.session || null).copyInto({ release: true }),
        new ivm.ExternalCopy(this.form).copyInto({ release: true }),
        utils ? utils.derefInto({ release: true }) : undefined,
      ]);
    } finally {
      setup.release();
    }
  }

  public async execute(): Promise<any> {
    if (!this.context) {
      throw new Error("Context not initialized");
    }
    if (debug) {
      console.log("compileUserScript", this.block.key);
    }

    const script = this.runtime.blockScript(this.block.executable || "");
    await script.run(this.context, { timeout: this.timeout });

    this.startTime = Date.now();
    const fnReference: ivm.Reference = await this.context.global.get("execute", { reference: true });
    let timeoutId: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        fnReference.apply(undefined, [], {
          // Corta la parte sincrona (bucles infinitos) dentro del isolate.
          timeout: this.timeout * 1000,
          result: { promise: true, copy: true },
        }),
        new Promise((_, reject) => {
          timeoutId = setTimeout(() => reject(new Error("Timeout")), this.timeout * 1000);
        }),
      ]);
    } catch (error) {
      console.log("Released", this.block.key);
      throw error;
    } finally {
      clearTimeout(timeoutId);
      fnReference.release();
    }
  }

  public release() {
    try {
      this.context?.release();
    } catch {}
    this.log.close();
    this.context = null;
  }
}
