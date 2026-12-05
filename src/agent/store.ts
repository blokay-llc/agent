import fs from "fs";
import path from "path";
import { sha256Hex } from "./identity";

/**
 * Copia local legible del código que corre este agente y aprobación de versiones nuevas.
 *
 * - Cada versión de un bloque o monitor que llega se guarda en `<data>/blocks/<id>/<hash>.json` (o `monitors/`), con
 *   su código y sus utils: el cliente ve en su disco exactamente qué corrió contra su base.
 * - Con `approve_new_versions: true` una versión que no está aprobada no corre: queda en `pending.json` hasta
 *   `blokay-agent approve <hash>`.
 */
export type Kind = "block" | "monitor";
export type CodeVersion = { kind: Kind; id: string; name: string; executable: string; utils: Record<string, string> };
export type PendingEntry = { kind: Kind; id: string; name: string; hash: string; receivedAt: string };

const safe = (id: string) => String(id).replace(/[^\w.-]/g, "_").slice(0, 120) || "_";

// JSON con las utils ordenadas: sin ambigüedad entre dónde termina una clave y empieza su valor.
export const versionHash = (v: Pick<CodeVersion, "executable" | "utils">) => {
  const utils = Object.keys(v.utils ?? {})
    .sort()
    .map((k) => [k, String(v.utils[k])]);
  return sha256Hex(JSON.stringify({ executable: String(v.executable), utils }));
};

/** Pendientes que coinciden con `prefix`: el hash completo o un prefijo de al menos 12 caracteres. */
export class AmbiguousHashError extends Error {
  constructor(public prefix: string) {
    super(`"${prefix}" matches more than one pending version: use the full hash`);
  }
}

export class LocalStore {
  constructor(private readonly dir: string) {}

  private readJson<T>(name: string, fallback: T): T {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.dir, name), "utf8")) as T;
    } catch {
      return fallback;
    }
  }

  private writeJson(name: string, value: unknown) {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o750 });
    const file = path.join(this.dir, name);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2), { mode: 0o640 });
    fs.renameSync(`${file}.tmp`, file);
  }

  /** Guarda la versión (si no estaba) y devuelve su hash. */
  save(v: CodeVersion): string {
    const hash = versionHash(v);
    const folder = path.join(this.dir, v.kind === "block" ? "blocks" : "monitors", safe(v.id));
    const file = path.join(folder, `${hash}.json`);
    fs.mkdirSync(folder, { recursive: true, mode: 0o750 });
    const body = { kind: v.kind, id: v.id, name: v.name, hash, receivedAt: new Date().toISOString(), executable: v.executable, utils: v.utils };
    try {
      // "wx": solo si no existe, en una sola operación (sin carrera entre revisar y escribir).
      fs.writeFileSync(file, JSON.stringify(body, null, 2), { mode: 0o640, flag: "wx" });
    } catch (err: any) {
      if (err?.code !== "EEXIST") throw err;
    }
    return hash;
  }

  approved(): Set<string> {
    return new Set(this.readJson<string[]>("approved.json", []));
  }

  pending(): PendingEntry[] {
    return this.readJson<PendingEntry[]>("pending.json", []);
  }

  isApproved(hash: string) {
    return this.approved().has(hash);
  }

  addPending(entry: PendingEntry) {
    const list = this.pending();
    if (list.some((p) => p.hash === entry.hash)) return;
    list.push(entry);
    this.writeJson("pending.json", list);
  }

  /** Aprueba hashes (o todos los pendientes con "all"). Devuelve los aprobados. */
  approve(hashes: string[] | "all"): PendingEntry[] {
    const pending = this.pending();
    let chosen: PendingEntry[];
    if (hashes === "all") chosen = pending;
    else {
      // Cada prefijo tiene que señalar una sola versión: dos versiones con el mismo prefijo (una inocente y otra no)
      // nunca se aprueban juntas.
      chosen = [];
      for (const h of hashes.map((x) => x.toLowerCase())) {
        if (h.length < 12) continue;
        const matches = pending.filter((p) => p.hash.startsWith(h));
        if (matches.length > 1) throw new AmbiguousHashError(h);
        if (matches[0] && !chosen.includes(matches[0])) chosen.push(matches[0]);
      }
    }
    if (!chosen.length) return [];
    const approved = this.approved();
    for (const p of chosen) approved.add(p.hash);
    this.writeJson("approved.json", [...approved]);
    this.writeJson("pending.json", pending.filter((p) => !chosen.includes(p)));
    return chosen;
  }

  /** Cuántos bloques y monitors distintos tiene guardados. */
  counts() {
    const count = (sub: string) => {
      try {
        return fs.readdirSync(path.join(this.dir, sub)).length;
      } catch {
        return 0;
      }
    };
    return { blocks: count("blocks"), monitors: count("monitors"), pending: this.pending().length };
  }
}
