import os from "os";
import { Backoff, sleep } from "./backoff";
import { NetworkError, ServerError, type BlokayClient } from "./client";
import type { AgentConfig } from "./config";
import type { Signer } from "./identity";
import { summarize, type Job, type JobRunner } from "./jobs";
import { errorMessage, log } from "./log";
import type { LocalStore } from "./store";

/**
 * Conexión persistente con Blokay: saludo + long-poll sin fin.
 *
 * - Si la conexión se cae, Blokay no responde o responde 5xx, el agente espera unos segundos (2 s, 4 s, 8 s… hasta
 *   30 s, con jitter) y reintenta, **para siempre**, hasta volver a conectar. Al reconectar saluda de nuevo.
 * - Solo se detiene si el agente fue revocado o borrado en Blokay (403 / 401 `unknownAgent`): ahí reintentar no sirve.
 * - Reloj desfasado (`clockSkew`): lo dice en el log y sigue reintentando (se arregla al corregir la hora).
 * - Los resultados que no se pudieron entregar se reintentan mientras Blokay los siga esperando.
 */

export const PROTOCOL_VERSION = 2;
/** Un trabajo emitido hace más de esto (o con la hora de emisión en el futuro) se rechaza: no se puede reenviar. */
export const JOB_MAX_AGE_MS = 10 * 60_000;
const JOB_MAX_FUTURE_MS = 2 * 60_000;
/** Por encima del long-poll de Blokay (25 s): si pasa esto, el request quedó colgado. */
const POLL_TIMEOUT_MS = 45_000;
/** Cada cuánto se vuelve a saludar (inventario y conexiones al día) aunque no se haya caído. */
const HELLO_EVERY_MS = 10 * 60_000;
/** Trabajos en paralelo como máximo. */
const MAX_CONCURRENT = 32;
/** Cuánto se intenta entregar un resultado (Blokay espera como mucho lo que dura el trabajo + margen). */
const RESULT_RETRY_MS = 5 * 60_000;

/** Fin del bucle: agente revocado o borrado. El proceso sale con `EXIT_REVOKED` y systemd no lo reinicia. */
export class FatalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FatalError";
  }
}
export const EXIT_REVOKED = 78;

export type LoopDeps = {
  client: BlokayClient;
  signer: Signer;
  runner: JobRunner;
  store: LocalStore;
  config: () => AgentConfig;
  version: string;
  /** Llave de Blokay fijada al registrarse. */
  pinnedSigningKey: string;
  backoff?: Backoff;
  now?: () => number;
  /** Un poll vacío que vuelve antes de esto (Blokay o un proxy que no espera) se espacia: no se martilla a Blokay. */
  minPollMs?: number;
};

export type LoopState = {
  connected: boolean;
  since: number | null;
  lastError: string | null;
  failures: number;
};

const FATAL_CODES = new Set(["revoked", "unknownAgent", "badSignature"]);

export class AgentLoop {
  readonly state: LoopState = { connected: false, since: null, lastError: null, failures: 0 };
  private stopper = new AbortController();
  private needHello = true;
  private lastHello = 0;
  private running = 0;
  private queue: Job[] = [];
  private backoff: Backoff;
  private now: () => number;
  private inflight = new Set<Promise<void>>();

  constructor(private readonly deps: LoopDeps) {
    this.backoff = deps.backoff ?? new Backoff();
    this.now = deps.now ?? Date.now;
  }

  /** Vuelve a saludar en la próxima vuelta (p. ej. tras recargar agent.yaml). */
  refresh() {
    this.needHello = true;
  }

  stop() {
    this.stopper.abort();
  }

  get stopped() {
    return this.stopper.signal.aborted;
  }

  /** Corre hasta `stop()`; lanza `FatalError` si Blokay revocó al agente. */
  async run(): Promise<void> {
    const signal = this.stopper.signal;
    while (!signal.aborted) {
      try {
        if (this.needHello || this.now() - this.lastHello > HELLO_EVERY_MS) await this.hello();
        const started = this.now();
        const { jobs } = await this.deps.client.post<{ jobs: Job[] }>("/v1/agent/poll", {}, { timeoutMs: POLL_TIMEOUT_MS, signal });
        this.connectedNow();
        for (const job of jobs ?? []) this.enqueue(job);
        const minPoll = this.deps.minPollMs ?? 1_000;
        if (!jobs?.length && this.now() - started < minPoll) await sleep(minPoll - (this.now() - started), signal);
      } catch (err) {
        if (signal.aborted) break;
        this.handleFailure(err);
        const wait = this.backoff.next();
        this.state.failures = this.backoff.failures;
        log.warn({ retryInSeconds: Math.round(wait / 1000), attempt: this.backoff.failures, error: this.state.lastError }, "Blokay unreachable, retrying");
        await sleep(wait, signal);
      }
    }
    await Promise.allSettled([...this.inflight]);
  }

  private connectedNow() {
    if (!this.state.connected) {
      log.info({ afterAttempts: this.backoff.failures }, "connected to Blokay");
      this.state.since = this.now();
    }
    this.state.connected = true;
    this.state.lastError = null;
    this.state.failures = 0;
    this.backoff.reset();
  }

  private handleFailure(err: unknown) {
    const wasConnected = this.state.connected;
    this.state.connected = false;
    this.state.since = null;
    // Tras una caída se saluda de nuevo (Blokay pudo reiniciarse y perder quién está conectado).
    this.needHello = true;
    if (err instanceof ServerError) {
      if (err.status === 403 || (err.status === 401 && FATAL_CODES.has(err.code))) {
        throw new FatalError(
          err.code === "revoked"
            ? "This agent was revoked in Blokay. Register it again with a new install token."
            : `Blokay rejected this agent (${err.code}). Register it again with a new install token.`,
        );
      }
      if (err.code === "clockSkew") {
        this.state.lastError = "clock out of sync: check NTP on this server (Blokay accepts up to 5 minutes)";
        return;
      }
    }
    this.state.lastError = err instanceof NetworkError || err instanceof ServerError ? err.message : errorMessage(err);
    if (wasConnected) log.warn({ error: this.state.lastError }, "connection to Blokay lost");
  }

  private async hello() {
    const config = this.deps.config();
    const counts = this.deps.store.counts();
    const body = {
      version: this.deps.version,
      hostname: os.hostname(),
      platform: `${process.platform}-${process.arch}`,
      protocol: PROTOCOL_VERSION,
      datasources: config.connections.map((c) => ({ id: c.datasource, engine: c.engine, sandbox: Boolean(c.sandbox) })),
      inventory: {
        ...counts,
        approveNewVersions: config.approveNewVersions,
        directSql: config.connections.some((c) => c.rules.directSql),
      },
    };
    const res = await this.deps.client.post<{
      accepted: number[];
      rejected: { id: number; reason: string }[];
      latestVersion: string | null;
      signingPublicKey: string;
    }>("/v1/agent/hello", body, { timeoutMs: 30_000, signal: this.stopper.signal });
    this.needHello = false;
    this.lastHello = this.now();
    for (const r of res.rejected ?? []) {
      log.warn(
        { datasource: r.id, reason: r.reason },
        r.reason === "notAgent"
          ? "Blokay rejected this datasource: its connection type is not 'My own infrastructure'"
          : "Blokay rejected this datasource: it does not exist in this agent's workspace",
      );
    }
    log.info({ datasources: res.accepted ?? [] }, "hello accepted");
    if (res.signingPublicKey && res.signingPublicKey !== this.deps.pinnedSigningKey) {
      // Nunca se cambia la llave fijada desde la red: los trabajos firmados con otra llave se rechazan.
      log.error({}, "Blokay signing key changed; jobs will be rejected until this agent is registered again");
    }
    if (res.latestVersion && newer(res.latestVersion, this.deps.version)) {
      log.info({ current: this.deps.version, latest: res.latestVersion }, "a new blokay-agent version is available");
    }
  }

  private enqueue(job: Job) {
    this.queue.push(job);
    this.drain();
  }

  private drain() {
    while (this.running < MAX_CONCURRENT && this.queue.length) {
      const job = this.queue.shift()!;
      this.running++;
      const task = this.handle(job).finally(() => {
        this.running--;
        this.inflight.delete(task);
        this.drain();
      });
      this.inflight.add(task);
    }
  }

  /** Ids de trabajos ya recibidos (id → hora de emisión), para no correr dos veces el mismo. */
  private seen = new Map<string, number>();

  private rejection(name: string, message: string) {
    return { type: "exception", content: { name, message, key: null, description: "" } };
  }

  /** Por qué se rechaza el trabajo antes de correrlo; null si es válido. */
  private refuse(job: Job): unknown {
    if (!this.deps.signer.verifyJob(job)) {
      log.error({ jobId: job.id, op: job.op }, "job signature is invalid; rejected");
      return this.rejection("AGENT_BAD_SIGNATURE", "The agent rejected a job with an invalid signature");
    }
    const now = this.now();
    if (job.issuedAt < now - JOB_MAX_AGE_MS || job.issuedAt > now + JOB_MAX_FUTURE_MS) {
      log.error({ jobId: job.id, op: job.op, issuedAt: job.issuedAt }, "job is expired or from the future; rejected");
      return this.rejection("AGENT_JOB_EXPIRED", "The agent rejected an expired job (check the server clock)");
    }
    for (const [id, issuedAt] of this.seen) if (issuedAt < now - JOB_MAX_AGE_MS - JOB_MAX_FUTURE_MS) this.seen.delete(id);
    if (this.seen.has(job.id)) {
      log.error({ jobId: job.id, op: job.op }, "job was already received; rejected");
      return this.rejection("AGENT_JOB_REPLAYED", "The agent rejected a job it had already received");
    }
    this.seen.set(job.id, job.issuedAt);
    return null;
  }

  /** Verifica, corre y entrega un trabajo. Nunca lanza. */
  async handle(job: Job): Promise<void> {
    if (!job || typeof job !== "object" || typeof job.id !== "string" || !job.id) {
      log.error({}, "malformed job; ignored");
      return;
    }
    let result: unknown;
    try {
      result = this.refuse(job);
      if (!result) {
        let input: any = null;
        const started = this.now();
        try {
          input = JSON.parse(job.payload);
          result = await this.deps.runner.run(job.op, input);
        } catch (err) {
          result = this.rejection("AGENT_ERROR", errorMessage(err));
        }
        try {
          if (job.op !== "sql-progress" && job.op !== "block-logs") log.info(summarize(job.op, input, result, this.now() - started), "execution");
        } catch {
          // Un payload con forma rara no puede tumbar el agente por el log.
        }
      }
    } catch (err) {
      result = this.rejection("AGENT_ERROR", errorMessage(err));
    }
    try {
      await this.deliver(job, result);
    } catch (err) {
      log.error({ jobId: job.id, err: errorMessage(err) }, "could not deliver result");
    }
  }

  private async deliver(job: Job, result: unknown) {
    const deadline = this.now() + RESULT_RETRY_MS;
    const backoff = new Backoff(1_000, 15_000);
    while (!this.stopped) {
      try {
        await this.deps.client.post("/v1/agent/result", { jobId: job.id, result: result ?? null }, { timeoutMs: 60_000 });
        return;
      } catch (err) {
        // Demasiado grande para Blokay: se avisa con un error en vez de dejar la ejecución esperando.
        if (err instanceof ServerError && err.status === 413 && (result as any)?.type !== "exception") {
          result = { type: "exception", content: { name: "AGENT_RESULT_TOO_LARGE", message: "The result is too large to send to Blokay (50 MB). Return fewer rows.", key: null, description: "" } };
          continue;
        }
        const fatal = err instanceof ServerError && !err.transient;
        if (fatal || this.now() > deadline) {
          log.warn({ jobId: job.id, error: errorMessage(err) }, "could not deliver result");
          return;
        }
        await sleep(backoff.next(), this.stopper.signal);
      }
    }
  }
}

/** ¿`a` es una versión semver mayor que `b`? */
export function newer(a: string, b: string): boolean {
  const parts = (v: string) => v.replace(/^v/, "").split(/[.-]/).slice(0, 3).map((n) => Number(n) || 0);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}
