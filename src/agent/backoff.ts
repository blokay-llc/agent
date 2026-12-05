/**
 * Espera entre reintentos al reconectar: exponencial desde `baseMs` hasta `maxMs`, con jitter (±20%) para que muchos
 * agentes no golpeen a Blokay al mismo tiempo cuando vuelve. Nunca se rinde: el agente reintenta hasta conectar.
 */
export class Backoff {
  private attempt = 0;

  constructor(
    private readonly baseMs = 2_000,
    private readonly maxMs = 30_000,
    private readonly random: () => number = Math.random,
  ) {}

  /** Cuánto esperar antes del próximo intento (y cuenta el intento). */
  next(): number {
    const raw = Math.min(this.maxMs, this.baseMs * 2 ** Math.min(this.attempt, 16));
    this.attempt++;
    const jitter = raw * 0.2 * (this.random() * 2 - 1);
    return Math.max(this.baseMs / 2, Math.round(raw + jitter));
  }

  /** Intentos fallidos seguidos. */
  get failures() {
    return this.attempt;
  }

  reset() {
    this.attempt = 0;
  }
}

/** Espera `ms` o hasta que `signal` aborte. */
export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
