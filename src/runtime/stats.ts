// Estadisticas recientes por business, en memoria del proceso principal. Ventana movil de WINDOW_MIN minutos en
// cubetas de un minuto: alimenta la vista de memoria de Uso. El worker del backend se lleva los minutos cerrados con
// /stats/flush y los confirma con /stats/ack (los guarda en la BD); los no confirmados se reenvian en el siguiente
// flush. Solo hay cubetas de minutos con proceso vivo o ejecuciones: sin uso no se guarda nada.

const WINDOW_MIN = 60;
const MINUTE = 60 * 1000;

type BlockAgg = { label: string; executions: number; errors: number; totalMs: number; maxMs: number; peakMemoryMb: number };

type Bucket = {
  executions: number;
  errors: number;
  totalMs: number;
  maxMs: number;
  // Maximo de RSS visto en el minuto (muestreo + pico de cada ejecucion).
  memoryMb: number;
  concurrent: number;
  // Salidas inesperadas del proceso (p. ej. sin memoria).
  crashes: number;
  blocks: Map<string, BlockAgg>;
  // Ya guardado por el backend (/stats/ack).
  flushed: boolean;
};

const newBucket = (): Bucket => ({
  executions: 0,
  errors: 0,
  totalMs: 0,
  maxMs: 0,
  memoryMb: 0,
  concurrent: 0,
  crashes: 0,
  blocks: new Map(),
  flushed: false,
});

class BusinessStats {
  private buckets = new Map<number, Bucket>();

  private bucket(now = Date.now()) {
    const t = Math.floor(now / MINUTE) * MINUTE;
    let b = this.buckets.get(t);
    if (!b) {
      b = newBucket();
      this.buckets.set(t, b);
      this.prune(now);
    }
    return b;
  }

  prune(now = Date.now()) {
    const min = Math.floor(now / MINUTE) * MINUTE - (WINDOW_MIN - 1) * MINUTE;
    for (const t of this.buckets.keys()) if (t < min) this.buckets.delete(t);
  }

  empty() {
    return this.buckets.size === 0;
  }

  // Minutos ya cerrados (no van a cambiar) que el backend todavia no confirmo.
  closedUnflushed(now = Date.now()) {
    const current = Math.floor(now / MINUTE) * MINUTE;
    return [...this.buckets.entries()].filter(([t, b]) => t < current && !b.flushed);
  }

  memory(mb: number) {
    const b = this.bucket();
    if (mb > b.memoryMb) b.memoryMb = mb;
  }

  concurrent(n: number) {
    const b = this.bucket();
    if (n > b.concurrent) b.concurrent = n;
  }

  crash() {
    this.bucket().crashes++;
  }

  execution(e: { blockId: string; label: string; ms: number; error: boolean; memoryMb: number }) {
    const b = this.bucket();
    b.executions++;
    if (e.error) b.errors++;
    b.totalMs += e.ms;
    if (e.ms > b.maxMs) b.maxMs = e.ms;
    if (e.memoryMb > b.memoryMb) b.memoryMb = e.memoryMb;

    const key = String(e.blockId ?? "");
    let agg = b.blocks.get(key);
    if (!agg) {
      agg = { label: e.label || "", executions: 0, errors: 0, totalMs: 0, maxMs: 0, peakMemoryMb: 0 };
      b.blocks.set(key, agg);
    }
    agg.executions++;
    if (e.error) agg.errors++;
    agg.totalMs += e.ms;
    if (e.ms > agg.maxMs) agg.maxMs = e.ms;
    if (e.memoryMb > agg.peakMemoryMb) agg.peakMemoryMb = e.memoryMb;
    if (e.label) agg.label = e.label;
  }

  // Serie completa de la ventana (minutos sin actividad en cero) y bloques agregados, los mas pesados primero.
  snapshot(now = Date.now()) {
    this.prune(now);
    const last = Math.floor(now / MINUTE) * MINUTE;
    const timeline = [];
    const blocks = new Map<string, BlockAgg>();
    let crashes = 0;
    for (let i = WINDOW_MIN - 1; i >= 0; i--) {
      const t = last - i * MINUTE;
      const b = this.buckets.get(t);
      timeline.push({
        t,
        executions: b?.executions ?? 0,
        errors: b?.errors ?? 0,
        avgMs: b && b.executions ? Math.round(b.totalMs / b.executions) : null,
        maxMs: b?.maxMs ?? 0,
        memoryMb: b?.memoryMb ? Math.round(b.memoryMb) : null,
        concurrent: b?.concurrent ?? 0,
      });
      if (!b) continue;
      crashes += b.crashes;
      for (const [id, a] of b.blocks) {
        const acc = blocks.get(id);
        if (!acc) {
          blocks.set(id, { ...a });
          continue;
        }
        acc.executions += a.executions;
        acc.errors += a.errors;
        acc.totalMs += a.totalMs;
        acc.maxMs = Math.max(acc.maxMs, a.maxMs);
        acc.peakMemoryMb = Math.max(acc.peakMemoryMb, a.peakMemoryMb);
        if (a.label) acc.label = a.label;
      }
    }
    return {
      windowMinutes: WINDOW_MIN,
      timeline,
      crashes,
      blocks: [...blocks.entries()]
        .map(([blockId, a]) => ({
          blockId,
          label: a.label,
          executions: a.executions,
          errors: a.errors,
          avgMs: Math.round(a.totalMs / a.executions),
          maxMs: a.maxMs,
          peakMemoryMb: Math.round(a.peakMemoryMb),
        }))
        .sort((a, b) => b.peakMemoryMb - a.peakMemoryMb || b.executions - a.executions)
        .slice(0, 10),
    };
  }
}

const all = new Map<string, BusinessStats>();

type FlushedMinute = { businessId: string; t: number; bucket: Bucket };
const batches = new Map<string, FlushedMinute[]>();
let batchSeq = 0;

// Minutos cerrados sin confirmar de todos los business, con sus bloques. Un flush sin ack no pierde nada: se reenvia.
export function flushStats(now = Date.now()) {
  const items: FlushedMinute[] = [];
  for (const [businessId, s] of all) {
    for (const [t, bucket] of s.closedUnflushed(now)) items.push({ businessId, t, bucket });
  }
  const batchId = `${now}-${++batchSeq}`;
  batches.set(batchId, items);
  // Solo importa el ultimo par de lotes; los viejos sin ack se vuelven a incluir en el siguiente flush.
  for (const id of [...batches.keys()].slice(0, -5)) batches.delete(id);
  return {
    batchId,
    minutes: items.map(({ businessId, t, bucket: b }) => ({
      businessId,
      t,
      executions: b.executions,
      errors: b.errors,
      totalMs: b.totalMs,
      maxMs: b.maxMs,
      memoryMb: Math.round(b.memoryMb),
      concurrent: b.concurrent,
      crashes: b.crashes,
      blocks: [...b.blocks.entries()].map(([blockId, a]) => ({
        blockId,
        executions: a.executions,
        errors: a.errors,
        totalMs: a.totalMs,
        maxMs: a.maxMs,
        peakMemoryMb: Math.round(a.peakMemoryMb),
      })),
    })),
  };
}

export function ackStats(batchId: string) {
  const items = batches.get(batchId);
  if (!items) return 0;
  for (const item of items) item.bucket.flushed = true;
  batches.delete(batchId);
  return items.length;
}

export function statsFor(businessId: string) {
  const key = String(businessId);
  let s = all.get(key);
  if (!s) {
    s = new BusinessStats();
    all.set(key, s);
  }
  return s;
}

// Olvida los business sin actividad en la ventana.
setInterval(() => {
  for (const [id, s] of all) {
    s.prune();
    if (s.empty()) all.delete(id);
  }
}, 5 * MINUTE).unref();
