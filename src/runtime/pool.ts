import { fork, spawn, ChildProcess } from "child_process";
import { uuidv4 } from "./helpers/functions";
import { createException } from "./helpers/errors";
import path from "path";
import { statsFor } from "./stats";
import { asBusinessUser, businessUid, childEnv, uidIsolation } from "./helpers/sandbox";

interface Execution {
  blockId: string;
  startTime: number;
  endTime: number;
  label: string;
  ipAddress: string;
  extra1: string | number | null;
  type: string;
}

type Pending = { resolve: (response: any) => void; timer: NodeJS.Timeout | null };

// Un business sin actividad por este tiempo libera su proceso (y con el sus conexiones a BD).
const IDLE_MS = Number(process.env.EXECUTOR_IDLE_MINUTES || 60) * 60 * 1000;
// Margen sobre el timeout del bloque antes de dar por perdida la respuesta del hijo.
const EXECUTE_GRACE_MS = 30 * 1000;
const CALL_TIMEOUT_MS = 10 * 60 * 1000;
// Cada cuanto se muestrea la memoria de los procesos vivos para la grafica de Uso.
const MEMORY_SAMPLE_MS = 15 * 1000;

// Un proceso hijo por business. Se crea al primer uso y, si muere, se vuelve a crear en la siguiente llamada
// (antes se recreaba en "disconnect" incluso tras un kill intencional, dejando procesos huerfanos).
class PoolItem {
  public executions = new Map<string, Execution>();
  public lastUsed: number = Date.now();
  private child: ChildProcess | null = null;
  private pending = new Map<string, Pending>();
  private seq = 0;
  private closed = false;
  private startedAt: number | null = null;

  constructor(
    private businessId: string,
    public memoryLimit: number
  ) {}

  private spawn(): ChildProcess {
    // Compilado: dist/runtime/worker/index.js. En desarrollo (tsx): el .ts, cargando tsx en el hijo.
    const ts = __filename.endsWith(".ts");
    const filePath = path.join(__dirname, "worker", ts ? "index.ts" : "index.js");
    const execArgv = ["--max-old-space-size=" + this.memoryLimit, ...(ts ? ["--import", "tsx"] : [])];
    // El hijo corre el código de los bloques: recibe solo lo que necesita, no el entorno del agente.
    const env = childEnv({
      business: String(this.businessId ?? "defaultId"),
      memoryLimit: "" + (this.memoryLimit || 128),
    });

    let child: ChildProcess;
    if (uidIsolation()) {
      // Un usuario del sistema por business (ver helpers/sandbox.ts); el canal IPC es el mismo que el de `fork`.
      const run = asBusinessUser(businessUid(this.businessId), process.execPath, [...execArgv, filePath]);
      child = spawn(run.command, run.args, { env, stdio: ["ignore", "inherit", "inherit", "ipc"] });
    } else {
      child = fork(filePath, [], { execArgv, env });
    }
    this.startedAt = Date.now();

    child.on("message", (msg: any) => {
      const pending = msg?.id && this.pending.get(msg.id);
      if (pending) this.settle(msg.id, msg.response);
    });
    child.on("error", (err) => console.log(`${this.businessId} child process error`, err.message));
    child.once("exit", (code, signal) => {
      console.log(`${this.businessId} child process exit`, code ?? signal);
      if (this.child === child) {
        this.child = null;
        this.startedAt = null;
      }
      // Un kill intencional (release o inactividad) no cuenta como caida.
      if (!this.closed) statsFor(this.businessId).crash();
      // Lo que esperaba respuesta de este proceso ya no la va a recibir.
      for (const id of [...this.pending.keys()]) {
        this.settle(id, createException("EXECUTOR_EXIT", `Executor process exited (${code ?? signal})`));
      }
    });
    return child;
  }

  private settle(id: string, response: any) {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    if (pending.timer) clearTimeout(pending.timer);
    pending.resolve(response);
  }

  private callFunction(params: any, type: string, timeoutMs = CALL_TIMEOUT_MS): Promise<any> {
    if (this.closed) {
      return Promise.resolve(createException("EXECUTOR_CLOSED", "Executor context was released"));
    }
    if (!this.child || !this.child.connected) this.child = this.spawn();
    const child = this.child;
    const id = String(++this.seq);

    return new Promise((resolve) => {
      const timer = setTimeout(() => this.settle(id, createException("Timeout", "Executor did not respond")), timeoutMs);
      this.pending.set(id, { resolve, timer });
      child.send({ id, params, type }, (err) => {
        if (err) this.settle(id, createException("EXECUTOR_IPC", err.message));
      });
    });
  }

  busy() {
    return this.executions.size > 0 || this.pending.size > 0;
  }

  currentExecutions() {
    return this.executions.size;
  }

  getMemoryUsage(): Promise<number> {
    // Sin proceso vivo no hay memoria en uso (no se crea uno solo para medirla).
    if (!this.child?.connected) return Promise.resolve(0);
    return this.callFunction(null, "memory", 5000).then((mb) => (typeof mb === "number" ? mb : 0));
  }

  getExecutions() {
    return [...this.executions.values()].map((e: Execution) => ({
      label: e.label,
      endTime: e.endTime,
      startTime: e.startTime,
      seconds: ((Date.now() - e.startTime) / 1000).toFixed(0),
      ipAddress: e.ipAddress,
      userId: e.extra1,
      type: e.type,
    }));
  }

  // Muestra de memoria para la grafica; sin proceso vivo no hace nada.
  async sampleMemory() {
    if (!this.child?.connected) return;
    const mb = await this.getMemoryUsage();
    if (mb > 0) statsFor(this.businessId).memory(mb);
  }

  info() {
    const alive = Boolean(this.child?.connected);
    return {
      alive,
      startedAt: alive ? this.startedAt : null,
      lastUsed: this.lastUsed,
      memoryLimitMb: this.memoryLimit,
      running: [...this.executions.values()].filter((e) => !e.endTime).length,
      // El proceso se libera solo tras este tiempo sin uso (y sin ejecuciones en curso).
      idleReleaseMinutes: IDLE_MS / 60000,
    };
  }

  blockLogs(params: any) {
    return this.callFunction(params, "block-logs", 30 * 1000);
  }

  async execute(params: any) {
    this.lastUsed = Date.now();
    const id = uuidv4();
    const execution: Execution = {
      type: params?.block?.type,
      blockId: params?.block?.id,
      label: params?.block?.description,
      startTime: Date.now(),
      endTime: 0,
      ipAddress: params.ipAddress,
      extra1: params.session?.extra1,
    };
    this.executions.set(id, execution);
    const stats = statsFor(this.businessId);
    stats.concurrent(this.info().running);
    let result: any = null;

    try {
      result = await this.callFunction(params, "execute", (Number(params.timeout) || 300) * 1000 + EXECUTE_GRACE_MS);
      return result;
    } finally {
      execution.endTime = Date.now();
      // Sin `stats` la ejecucion fallo (excepcion del bloque, timeout o caida del proceso).
      stats.execution({
        blockId: execution.blockId,
        label: execution.label,
        ms: execution.endTime - execution.startTime,
        error: !result?.stats,
        memoryMb: Number(result?.stats?.memoryUsage) || 0,
      });
      this.lastUsed = Date.now();
      // Sigue visible en /executions unos segundos despues de terminar.
      setTimeout(() => this.executions.delete(id), 10 * 1000).unref();
    }
  }

  public async executeSql(params: any) {
    this.lastUsed = Date.now();
    try {
      return await this.callFunction(params, "sql-executor");
    } finally {
      this.lastUsed = Date.now();
    }
  }

  public async executeTransaction(params: any) {
    this.lastUsed = Date.now();
    try {
      return await this.callFunction(params, "sql-transaction");
    } finally {
      this.lastUsed = Date.now();
    }
  }

  public async cancelSql(params: { queryId: string }) {
    return await this.callFunction(params, "sql-cancel", 30 * 1000);
  }

  public async progressSql(params: { queryId: string }) {
    return await this.callFunction(params, "sql-progress", 5 * 1000);
  }

  public async testConnection(params: any) {
    this.lastUsed = Date.now();
    return await this.callFunction(params, "test-connection", 60 * 1000);
  }

  public kill() {
    this.closed = true;
    this.child?.kill();
    this.child = null;
  }
}

class BusinessPool {
  pool = new Map<string, PoolItem>();
  cleanupInterval: ReturnType<typeof setInterval>;

  constructor() {
    this.cleanupInterval = setInterval(() => this.clearInactiveContexts(), 60 * 1000);
    this.cleanupInterval.unref();
    setInterval(() => {
      for (const item of this.pool.values()) item.sampleMemory().catch(() => {});
    }, MEMORY_SAMPLE_MS).unref();
  }

  // Estado del proceso y estadisticas recientes; existen aunque el proceso ya se haya liberado.
  stats(businessId: string) {
    const item = this.get(businessId);
    return {
      process: item ? item.info() : null,
      ...statsFor(businessId).snapshot(),
    };
  }

  has(businessId: string) {
    return this.pool.has(businessId);
  }

  get(businessId: string): PoolItem | null {
    return this.pool.get(businessId) || null;
  }

  createProcess(businessId: string, memoryLimit: number): PoolItem {
    const current = this.pool.get(businessId);
    if (current) {
      return current;
    }
    const item = new PoolItem(businessId, memoryLimit);
    this.pool.set(businessId, item);
    return item;
  }

  delete(businessId: string) {
    const entry = this.pool.get(businessId);
    if (entry) {
      entry.kill();
      this.pool.delete(businessId);
    }
  }

  clearInactiveContexts() {
    const now = Date.now();
    for (const [id, entry] of this.pool.entries()) {
      if (!entry.busy() && now - entry.lastUsed > IDLE_MS) {
        this.delete(id);
      }
    }
  }

  killAll() {
    for (const id of [...this.pool.keys()]) this.delete(id);
  }
}

const pool = new BusinessPool();
export default pool;
