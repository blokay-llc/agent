import type { AgentConfig, Connection, Database, Operation } from "./config";
import { OPERATIONS } from "./config";
import { errorMessage, log } from "./log";
import type { LocalStore } from "./store";

/**
 * Ejecuta un trabajo de Blokay en esta máquina. Antes de correr:
 * - Inyecta la conexión local (agent.yaml) de cada datasource. Blokay nunca manda credenciales y los datasources que
 *   no están en agent.yaml quedan sin conexión.
 * - Aplica las reglas locales, que Blokay no puede cambiar: operaciones permitidas, tablas bloqueadas, columnas
 *   enmascaradas, SQL directo sí/no, máximo de filas y timeout.
 * - Guarda la copia local del código y, si `approve_new_versions`, exige que la versión esté aprobada.
 */

export type Job = { id: string; op: string; issuedAt: number; payload: string; signature: string };

/** El runtime de ejecución (procesos aislados por empresa, ver src/runtime/pool.ts). */
export interface Runtime {
  execute(businessId: string, memoryLimit: number, params: any): Promise<any>;
  executeSql(businessId: string, memoryLimit: number, params: any): Promise<any>;
  executeTransaction(businessId: string, memoryLimit: number, params: any): Promise<any>;
  cancelSql(businessId: string, params: { queryId: string }): Promise<any>;
  progressSql(businessId: string, params: { queryId: string }): Promise<any>;
  testConnection(businessId: string, memoryLimit: number, params: any): Promise<any>;
  blockLogs(businessId: string, memoryLimit: number, params: any): Promise<any>;
}

export const exception = (name: string, message: string, key: string | null = null) => ({
  type: "exception" as const,
  content: { name, message, key, description: "" },
});

/** Respuesta de un bloque o monitor que no corrió (mismo formato que el executor). */
const failedRun = (name: string, message: string) => {
  const response = exception(name, message);
  return { response, text: JSON.stringify(response), stats: null };
};

const DEFAULT_MEMORY_MB = 1024;
/** Tope de memoria del proceso que corre el código, pida lo que pida Blokay. */
const MAX_MEMORY_MB = 2048;
/** Timeout cuando el trabajo no usa ningún datasource (p. ej. un bloque que solo hace fetch). */
const FALLBACK_TIMEOUT_SECONDS = 60;
/**
 * Clave del proceso hijo: una sola para todo el agente (atiende un solo workspace). Si saliera del payload, cada
 * businessId distinto abriría otro proceso.
 */
const POOL_KEY = "agent";

export class JobRunner {
  constructor(
    private config: AgentConfig,
    private readonly runtime: Runtime,
    private readonly store: LocalStore,
  ) {}

  setConfig(config: AgentConfig) {
    this.config = config;
  }

  private connection(id: unknown): Connection | undefined {
    return this.config.connections.find((c) => c.datasource === Number(id));
  }

  /** Operaciones bloqueadas: las que pidió Blokay más las que agent.yaml no permite. */
  private blocked(conn: Connection, fromBlokay: unknown): string[] {
    const blokay = Array.isArray(fromBlokay) ? fromBlokay.map(String) : [];
    const local = OPERATIONS.filter((op) => !conn.rules.operations.includes(op as Operation));
    return [...new Set([...blokay, ...local])];
  }

  /** El datasource que manda Blokay, con la conexión de agent.yaml (o sin conexión si aquí no está). */
  datasource(ds: any): any {
    const base = { id: ds?.id, name: ds?.name, businessId: ds?.businessId, workspaceId: ds?.workspaceId, environment: ds?.environment };
    if (ds?.unavailable) return { ...base, config: { database: null }, unavailable: String(ds.unavailable) };
    const conn = this.connection(ds?.id);
    if (!conn) {
      return { ...base, config: { database: null }, unavailable: `Datasource ${ds?.id} is not configured in this agent (agent.yaml)` };
    }
    const sandbox = ds?.environment === "sandbox";
    const database: Database | null = sandbox ? conn.sandbox : conn.database;
    if (!database) {
      return { ...base, config: { database: null }, unavailable: `Datasource ${ds?.id} has no sandbox connection in agent.yaml` };
    }
    return {
      ...base,
      config: { database: { ...database } },
      blockedOperations: this.blocked(conn, ds?.blockedOperations),
      agentRules: { restrictedTables: conn.rules.blockedTables, maskedColumns: conn.rules.mask },
    };
  }

  /** Timeout efectivo: el menor entre el de Blokay y el de agent.yaml de los datasources que atiende. */
  private timeout(requested: unknown, datasources: any[]): number {
    let limits = datasources.map((d) => this.connection(d?.id)?.rules.timeoutSeconds).filter((n): n is number => Boolean(n));
    // Sin datasources de agent.yaml en el trabajo: el menor de todas las conexiones (o 60 s), nunca sin tope local.
    if (!limits.length) limits = this.config.connections.map((c) => c.rules.timeoutSeconds);
    if (!limits.length) limits = [FALLBACK_TIMEOUT_SECONDS];
    const asked = Number(requested) || 300;
    return Math.min(asked, ...limits);
  }

  /** Copia local + aprobación. null = puede correr; si no, la respuesta de rechazo. */
  private checkVersion(kind: "block" | "monitor", id: string, name: string, executable: string, utils: Record<string, string>) {
    const hash = this.store.save({ kind, id, name, executable, utils });
    if (!this.config.approveNewVersions || this.store.isApproved(hash)) return { hash, rejected: null };
    this.store.addPending({ kind, id, name, hash, receivedAt: new Date().toISOString() });
    log.warn({ kind, id, name, hash }, "new version waiting for local approval");
    return {
      hash,
      rejected: failedRun(
        "AGENT_PENDING_APPROVAL",
        `This version of "${name}" is waiting for approval on the agent. Run: blokay-agent approve ${hash}`,
      ),
    };
  }

  async run(op: string, input: any): Promise<unknown> {
    const businessId = POOL_KEY;
    const asked = Number(input?.memoryLimit);
    const memory = Number.isFinite(asked) && asked > 0 ? Math.min(Math.max(Math.round(asked), 128), MAX_MEMORY_MB) : DEFAULT_MEMORY_MB;
    switch (op) {
      case "execute": {
        const block = input?.block ?? {};
        const datasources = (input?.datasources ?? []).map((d: any) => this.datasource(d));
        const utils = input?.utils ?? {};
        const check = this.checkVersion("block", String(block.id ?? ""), String(block.key ?? block.description ?? block.id ?? ""), String(block.executable ?? ""), utils);
        if (check.rejected) return check.rejected;
        return this.runtime.execute(businessId, memory, {
          businessId: input.businessId,
          block,
          datasources,
          utils,
          form: input.form ?? {},
          session: input.session ?? {},
          ipAddress: input.ipAddress ?? "",
          timeout: this.timeout(input.timeout, input.datasources ?? []),
        });
      }
      case "monitor": {
        const monitor = input?.monitor ?? {};
        if (!monitor.id || !monitor.executable) return failedRun("Error", "Invalid monitor");
        const datasources = (input?.datasources ?? []).map((d: any) => this.datasource(d));
        const utils = input?.utils ?? {};
        const check = this.checkVersion("monitor", String(monitor.id), String(monitor.name ?? monitor.id), String(monitor.executable), utils);
        if (check.rejected) return check.rejected;
        const block = { id: `monitor:${monitor.id}`, key: monitor.name, description: monitor.name, type: "monitor", executable: monitor.executable };
        return this.runtime.execute(businessId, memory, {
          businessId: input.businessId,
          block,
          datasources,
          utils,
          form: {},
          session: {},
          ipAddress: "",
          timeout: this.timeout(input.timeout, input.datasources ?? []),
        });
      }
      case "sql-execute":
      case "sql-transaction": {
        const conn = this.connection(input?.datasource?.id);
        if (conn && !conn.rules.directSql) {
          return exception("AGENT_DIRECT_SQL_DISABLED", "Direct SQL is disabled for this datasource on the agent (allow.direct_sql: false)");
        }
        const datasource = this.datasource(input?.datasource);
        if (datasource.unavailable) return exception("SANDBOX_NOT_CONFIGURED", datasource.unavailable);
        const guard = this.guard(conn!, input?.guard, op === "sql-execute");
        if (op === "sql-transaction") {
          return this.withSqlTimeout(businessId, conn!, undefined, () =>
            this.runtime.executeTransaction(businessId, memory, {
              datasource,
              statements: Array.isArray(input?.statements) ? input.statements.map(String) : [],
              expected: Array.isArray(input?.expected) ? input.expected : undefined,
              guard,
            }),
          );
        }
        return this.withSqlTimeout(businessId, conn!, input?.queryId, () =>
          this.runtime.executeSql(businessId, memory, {
            datasource,
            sql: String(input?.sql ?? ""),
            queryId: input?.queryId ? String(input.queryId) : undefined,
            guard,
            maxRows: conn!.rules.maxRows,
          }),
        );
      }
      case "sql-cancel":
        return this.runtime.cancelSql(businessId, { queryId: String(input?.queryId ?? "") });
      case "sql-progress":
        return this.runtime.progressSql(businessId, { queryId: String(input?.queryId ?? "") });
      case "schema": {
        const datasource = this.datasource(input?.datasource);
        if (datasource.unavailable) return exception("SANDBOX_NOT_CONFIGURED", datasource.unavailable);
        const schema = await this.runtime.testConnection(businessId, memory, { datasource });
        return withoutTables(schema, this.connection(input?.datasource?.id)?.rules.blockedTables ?? []);
      }
      case "block-logs":
        return this.runtime.blockLogs(businessId, memory, { blockId: input?.blockId });
      default:
        return exception("AGENT_UNKNOWN_OP", `This agent does not support "${op}". Update blokay-agent.`);
    }
  }

  /**
   * Guard del SQL directo con EXPLAIN: el que manda Blokay (permisos del usuario) más las tablas bloqueadas y las
   * columnas enmascaradas de agent.yaml. Sin guard de Blokay no se fuerza solo lectura (eso lo deciden las
   * operaciones permitidas).
   */
  guard(conn: Connection, fromBlokay: any, readOnlyDefault: boolean) {
    const tables = conn.rules.blockedTables;
    const mask = conn.rules.mask;
    if (!fromBlokay && !tables.length && !Object.keys(mask).length) return undefined;
    const masked: Record<string, string[]> = { ...(fromBlokay?.maskedColumns ?? {}) };
    for (const [t, cols] of Object.entries(mask)) masked[t] = [...new Set([...(masked[t] ?? []), ...cols])];
    return {
      restrictedTables: [...new Set([...(fromBlokay?.restrictedTables ?? []).map(String), ...tables])],
      restrictedColumns: fromBlokay?.restrictedColumns ?? {},
      maskedColumns: masked,
      ...(readOnlyDefault ? { readOnly: fromBlokay ? fromBlokay.readOnly !== false : false } : {}),
    };
  }

  /** Corta una consulta directa que pasa `limits.timeout_seconds` (y la cancela en la base). */
  private async withSqlTimeout(businessId: string, conn: Connection, queryId: unknown, run: () => Promise<any>) {
    let timer: NodeJS.Timeout | undefined;
    const limit = conn.rules.timeoutSeconds * 1000;
    const timeout = new Promise<any>((resolve) => {
      timer = setTimeout(() => {
        if (queryId) this.runtime.cancelSql(businessId, { queryId: String(queryId) }).catch(() => {});
        resolve(exception("Timeout", `The query exceeded ${conn.rules.timeoutSeconds}s (limits.timeout_seconds in agent.yaml)`));
      }, limit);
    });
    try {
      return await Promise.race([run(), timeout]);
    } catch (err) {
      return exception("Error", errorMessage(err));
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Esquema sin las tablas bloqueadas en agent.yaml: Blokay no ve ni su nombre ni sus columnas. */
export function withoutTables(schema: any, blocked: string[]): any {
  if (!blocked.length || !schema || typeof schema !== "object") return schema;
  const names = new Set(blocked.map((t) => t.toLowerCase().split(".").pop()!));
  const hidden = (name: unknown) => names.has(String(name ?? "").toLowerCase().split(".").pop()!);
  if (!Array.isArray(schema.tables)) return schema;
  const tables = schema.tables
    .filter((t: any) => !hidden(t?.name))
    // Ni las referencias que apuntan a una tabla bloqueada.
    .map((t: any) => ({
      ...t,
      columns: Array.isArray(t?.columns)
        ? t.columns.map((c: any) => (c && hidden(c.references?.table ?? c.refTable) ? { ...c, references: undefined, refTable: undefined, refColumn: undefined } : c))
        : t?.columns,
    }));
  return { ...schema, tables };
}

/** Resumen de una ejecución para el log local (sin filas ni secretos). */
export function summarize(op: string, input: any, result: any, ms: number) {
  const entry: Record<string, unknown> = { op, ms };
  const datasources = op === "execute" || op === "monitor" ? (input?.datasources ?? []).map((d: any) => d?.id) : [input?.datasource?.id];
  entry.datasources = datasources.filter((id: unknown) => id !== undefined);
  if (op === "execute") entry.block = { id: input?.block?.id, key: input?.block?.key };
  if (op === "monitor") entry.monitor = { id: input?.monitor?.id, name: input?.monitor?.name };
  // Solo el comienzo: los literales pueden traer datos personales.
  if (op === "sql-execute") entry.sql = String(input?.sql ?? "").slice(0, 200);
  if (op === "sql-transaction") entry.statements = (input?.statements ?? []).map((s: unknown) => String(s).slice(0, 500));
  const user = input?.session?.extra1 ?? input?.session?.userId;
  if (user !== undefined && user !== null) entry.user = user;
  const ex = result?.type === "exception" ? result : result?.response?.type === "exception" ? result.response : null;
  entry.status = ex ? "error" : "ok";
  if (ex) entry.error = ex.content?.name;
  if (result?.stats) {
    entry.rowsSelected = result.stats.rowsSelected;
    entry.rowsAffected = result.stats.rowsAffected;
  }
  if (Array.isArray(result?.content?.data)) entry.rows = result.content.data.length;
  if (result?.content?.truncated) entry.truncated = true;
  return entry;
}
