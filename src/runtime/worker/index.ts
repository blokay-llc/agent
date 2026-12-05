import fs from "fs";
import v8 from "v8";
import { ExecutionContext } from "./context";
import { IsolateRuntime } from "./runtime";
import { getConnection, withConnection } from "./connection";
import { lastResultSet, table, uuidv4 } from "../helpers/functions";
import { handleException } from "../helpers/errors";
import path from "path";
import { readLogs } from "../helpers/logs";
import { tmpDir } from "../helpers/sandbox";
import { GuardError, assertAllowed, guardException } from "./guard";
import { BlockedOperationError, assertOperations, splitStatements } from "./operations";
import { assertMasked, maskResult } from "./mask";

// Proceso hijo de un business (ver pool.ts): corre sus bloques en un isolate y su SQL con pools persistentes.

const businessId = process.env.business || "defaultId";
const memoryLimit = Number(process.env.memoryLimit) || 128;
// Tras este tiempo sin ejecuciones se libera el isolate (heap + scripts compilados); los pools de BD siguen.
const ISOLATE_IDLE_MS = 5 * 60 * 1000;
const id = uuidv4();

console.log(`${id} - starting ${businessId} with memory limit ${memoryLimit}`);

// --- Memoria -----------------------------------------------------------------------------------------------
// RSS = memoria real del proceso (heap de Node + heap del isolate + buffers + nativo). Antes se reportaba solo
// heapUsed de Node, muestreado cada 2 s: no incluia el isolate y bajaba antes de que el SO recuperara la memoria.
const rssMb = () => process.memoryUsage.rss() / 1024 / 1024;

// Pico de RSS durante cada ejecucion: se muestrea solo mientras hay ejecuciones en curso.
type Tracker = { peak: number };
const trackers = new Set<Tracker>();
let sampler: NodeJS.Timeout | null = null;

function trackMemory(): Tracker {
  const tracker = { peak: rssMb() };
  trackers.add(tracker);
  sampler ??= setInterval(() => {
    const rss = rssMb();
    for (const t of trackers) if (rss > t.peak) t.peak = rss;
  }, 250);
  return tracker;
}

function untrackMemory(tracker: Tracker) {
  tracker.peak = Math.max(tracker.peak, rssMb());
  trackers.delete(tracker);
  if (!trackers.size && sampler) {
    clearInterval(sampler);
    sampler = null;
  }
  return tracker.peak;
}

// --- Bloques -----------------------------------------------------------------------------------------------
let runtime: IsolateRuntime | null = null;
let executions = 0;

const getRuntime = () => {
  if (!runtime || runtime.disposed) {
    console.log(`${id} - ${businessId} start isolated`);
    runtime = new IsolateRuntime(memoryLimit);
  }
  return runtime;
};

const executeInContext = async (params: any) => {
  executions++;
  const tracker = trackMemory();
  let context: ExecutionContext | null = null;
  const { block, datasources, utils, form, session, ipAddress, timeout } = params;
  const rt = getRuntime();
  rt.lastUsed = Date.now();

  try {
    context = new ExecutionContext(rt, block);
    await context.initialize({ session, form, datasources, utils, ipAddress });
    context.setTimeout(timeout);
    const isolateResponse = await context.execute();

    return {
      response: isolateResponse || null,
      queries: context.queries,
      droppedQueries: context.droppedQueries,
      stats: {
        ...context.getStats(),
        memoryUsage: untrackMemory(tracker),
        currentExecutions: executions,
      },
    };
  } catch (err: any) {
    context?.console.error(err?.stack || err);
    const response = handleException(err, block);
    // Timeout con el isolate trabado (bucle infinito en codigo async): se descarta para no bloquear al resto.
    if (err?.message === "Timeout" && !(await rt.responsive(2000))) {
      console.log(`${id} - ${businessId} isolate unresponsive, disposing`);
      rt.dispose();
    }
    return {
      response,
      text: JSON.stringify(response),
      stats: null,
      queries: context?.queries ?? [],
      droppedQueries: context?.droppedQueries ?? 0,
    };
  } finally {
    untrackMemory(tracker);
    context?.release();
    executions--;
    rt.lastUsed = Date.now();
  }
};

setInterval(() => {
  if (runtime && executions === 0 && Date.now() - runtime.lastUsed > ISOLATE_IDLE_MS) {
    runtime.dispose();
    runtime = null;
  }
}, 60 * 1000).unref();

// --- SQL -----------------------------------------------------------------------------------------------------
// Consultas del explorador en curso (queryId -> cancelar en la BD) y cancelaciones que llegaron antes de arrancar.
const runningSql = new Map<string, () => Promise<void>>();
const earlyCancels = new Set<string>();
// Sentencias ya terminadas de cada consulta en curso (queryId -> contador), para mostrar el avance de un script.
const progressSql = new Map<string, () => number>();

const executeSql = async (params: any) => {
  const { datasource, sql, queryId, guard } = params;
  try {
    // Operaciones bloqueadas del datasource: para todos (admins incluidos), antes de tocar la BD.
    assertOperations(sql, datasource);
    const conn = await getConnection(datasource);
    if (queryId && earlyCancels.delete(queryId)) {
      throw new Error("Query cancelled");
    }
    // Editores: antes de correrla, EXPLAIN dice que tablas usa y si escribe; luego corre en solo lectura.
    // Sin `datasources.manage` el guard es de solo lectura; con él (editor con restricciones) puede escribir.
    const readOnly = Boolean(guard) && guard.readOnly !== false;
    // Con guard, un script de varias sentencias se inspecciona y corre de a una: EXPLAIN es de una sola sentencia y
    // las siguientes pueden usar tablas que crean las anteriores (CREATE TABLE … ; INSERT INTO …). Sin guard va entero.
    // Cada sentencia lleva la cabecera de auditoria de Blokay.
    const statements = guard ? splitStatements(sql, datasource?.config?.database?.dialect || "mysql") : [sql];
    const header = statements.length > 1 ? /^\s*\/\* Blokay explorer[^\n]*?\*\/\n?/.exec(sql)?.[0] ?? "" : "";
    let response: any;
    // Columnas enmascaradas: posiciones del resultado a tapar (solo si se seleccionan tal cual).
    let maskPositions: boolean[] | null = null;
    for (const [index, raw] of statements.entries()) {
      const statement = index > 0 && header ? `${header.trimEnd()}\n${raw}` : raw;
      if (guard) {
        const inspection = await conn.inspectWithReconnect(statement);
        assertAllowed(inspection, guard.restrictedTables || [], guard.restrictedColumns || {}, readOnly);
        maskPositions = assertMasked(inspection, guard.maskedColumns || {});
      }
      if (queryId && earlyCancels.delete(queryId)) throw new Error("Query cancelled");
      let inner = () => 0;
      if (queryId) progressSql.set(queryId, () => index + inner());
      response = await conn.query(statement, {
        replacements: {},
        type: "SELECT",
        readOnly,
        single: Boolean(guard),
        onCancelable: queryId
          ? (cancel) => {
              if (earlyCancels.delete(queryId)) cancel().catch(() => {});
              else runningSql.set(queryId, cancel);
            }
          : undefined,
        onProgress: queryId
          ? (done) => {
              inner = done;
            }
          : undefined,
      });
      // La cancelacion de esta sentencia ya no aplica (su conexion vuelve al pool); una que llegue antes de la
      // siguiente queda en `earlyCancels` y corta el script.
      if (queryId) runningSql.delete(queryId);
    }
    const result = maskResult(table(lastResultSet(response)), maskPositions);
    // Tope de filas de una consulta directa (`limits.max_rows` del agent.yaml).
    const maxRows = Number(params.maxRows) || 0;
    if (maxRows > 0 && Array.isArray(result?.content?.data) && result.content.data.length > maxRows) {
      result.content.data = result.content.data.slice(0, maxRows);
      result.content.truncated = true;
    }
    return result;
  } catch (err: any) {
    if (err instanceof GuardError) return guardException(err);
    if (err instanceof BlockedOperationError) {
      return { type: "exception", content: { name: err.name, message: err.message, key: err.operation, description: "" } };
    }
    return handleException(err, "");
  } finally {
    if (queryId) {
      runningSql.delete(queryId);
      progressSql.delete(queryId);
    }
  }
};

// Cambios de la grilla del explorador: todas las sentencias en una transaccion, o ninguna. Con `guard` (quien tiene
// tablas o columnas restringidas o enmascaradas en el datasource) cada sentencia se valida con EXPLAIN antes: puede
// escribir, pero no tocar lo restringido ni lo enmascarado (sus valores reales no los ve).
const executeTransaction = async (params: any) => {
  const { datasource, statements, expected, guard } = params;
  try {
    if (!Array.isArray(statements) || !statements.length) throw new Error("No statements");
    for (const sql of statements) assertOperations(String(sql), datasource);
    const conn = await getConnection(datasource);
    if (guard) {
      const offLimits: Record<string, string[]> = { ...(guard.restrictedColumns || {}) };
      for (const [table, cols] of Object.entries((guard.maskedColumns || {}) as Record<string, string[]>)) {
        offLimits[table] = [...(offLimits[table] || []), ...cols];
      }
      for (const sql of statements) {
        assertAllowed(await conn.inspectWithReconnect(String(sql)), guard.restrictedTables || [], offLimits, false);
      }
    }
    const affected = await conn.transaction(statements.map(String), Array.isArray(expected) ? expected : undefined);
    return { type: "transaction", content: { affected } };
  } catch (err: any) {
    if (err instanceof GuardError) return guardException(err);
    if (err instanceof BlockedOperationError) {
      return { type: "exception", content: { name: err.name, message: err.message, key: err.operation, description: "" } };
    }
    return handleException(err, "");
  }
};

const cancelSql = async (params: any) => {
  const queryId = String(params?.queryId || "");
  const cancel = runningSql.get(queryId);
  if (!cancel) {
    // Aun conectando: se cancela apenas tenga conexion. Se olvida al minuto si nunca llega.
    earlyCancels.add(queryId);
    setTimeout(() => earlyCancels.delete(queryId), 60 * 1000).unref();
    return { cancelled: false };
  }
  try {
    await cancel();
    return { cancelled: true };
  } catch (err: any) {
    return handleException(err, "");
  }
};

// Avance de una consulta de /sql-execute: `done` = sentencias terminadas; null si no esta corriendo.
const sqlProgress = (params: any) => {
  const read = progressSql.get(String(params?.queryId || ""));
  return { done: read ? read() : null };
};

const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Timeout")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
};

const testConnection = async (params: any) => {
  try {
    return await withTimeout(
      withConnection(params.datasource, (conn) => withTimeout(conn.getSchema(), 30 * 1000)),
      40 * 1000
    );
  } catch (err: any) {
    return handleException(err, "");
  }
};

// --- IPC -----------------------------------------------------------------------------------------------------
const handlers: Record<string, (params: any) => any> = {
  execute: executeInContext,
  "sql-executor": executeSql,
  "sql-cancel": cancelSql,
  "sql-progress": sqlProgress,
  "sql-transaction": executeTransaction,
  "test-connection": testConnection,
  "block-logs": (params) => readLogs(params.blockId, 100),
  memory: () => rssMb(),
};

process.on("message", async (msg: any) => {
  const handler = handlers[msg?.type];
  if (!handler || !process.send) return;
  let response: any;
  try {
    response = await handler(msg.params);
  } catch (err: any) {
    response = handleException(err, "");
  }
  process.send({ id: msg.id, response }, (err: any) => {
    if (err) console.log(`${id} - could not reply ${msg.type}`, err.message);
  });
});

setInterval(() => {
  process.title = `blokay-agent-runtime executions=${executions} memory=${rssMb().toFixed(0)}mb`;
}, 5000).unref();

process.on("SIGUSR2", () => {
  const snapshotStream = v8.getHeapSnapshot();
  snapshotStream.pipe(fs.createWriteStream(path.join(tmpDir(), String(businessId).replace(/[^\w-]/g, "") + "-heap.heapsnapshot"), { mode: 0o600 }));
});

process.on("disconnect", () => {
  console.log(`Disconnected from worker ${process.title}`);
  process.exit(1);
});
