import { requestSigningInput, sha256Hex, type Signer } from "./identity";

/**
 * Cliente HTTPS hacia Blokay. Siempre sale (nunca abre un puerto). Cada request va firmado con la llave del agente.
 * Respeta `HTTPS_PROXY` si Node lo tiene activo (`NODE_USE_ENV_PROXY=1`, Node 22.15+/24).
 */

/** Blokay respondió con un error (status y código `{ error }`). */
export class ServerError extends Error {
  constructor(
    public status: number,
    public code: string,
  ) {
    super(`Blokay responded ${status}${code ? ` (${code})` : ""}`);
    this.name = "ServerError";
  }

  /** Error de Blokay o del camino (5xx, 429, proxy): se reintenta. */
  get transient() {
    return this.status >= 500 || this.status === 429 || this.status === 408;
  }
}

/** No se pudo hablar con Blokay (red, DNS, TLS, timeout): se reintenta. */
export class NetworkError extends Error {
  constructor(cause: unknown) {
    super(`Cannot reach Blokay: ${describe(cause)}`);
    this.name = "NetworkError";
  }
}

const describe = (err: any): string => {
  const cause = err?.cause;
  const code = cause?.code || err?.code;
  const message = cause?.message || err?.message || String(err);
  return code && !String(message).includes(code) ? `${code} ${message}` : String(message);
};

export const USER_AGENT = (version: string) => `blokay-agent/${version} (${process.platform}; ${process.arch})`;

export type Fetch = typeof fetch;

export class BlokayClient {
  constructor(
    private readonly server: string,
    private readonly version: string,
    private readonly signer: Signer | null,
    private readonly agentId: string | null,
    private readonly fetchImpl: Fetch = fetch,
  ) {}

  /** POST con firma del agente. `timeoutMs` corta requests colgados (un proxy que no cierra). */
  async post<T>(urlPath: string, body: unknown, opts: { timeoutMs?: number; signal?: AbortSignal; signed?: boolean } = {}): Promise<T> {
    const text = JSON.stringify(body ?? {});
    const headers: Record<string, string> = { "content-type": "application/json", "user-agent": USER_AGENT(this.version) };
    if (opts.signed !== false) {
      if (!this.signer || !this.agentId) throw new Error("Agent is not registered");
      const timestamp = String(Date.now());
      headers["x-blokay-agent"] = this.agentId;
      headers["x-blokay-timestamp"] = timestamp;
      headers["x-blokay-signature"] = this.signer.sign(requestSigningInput("POST", urlPath, timestamp, sha256Hex(text)));
    }
    const timeout = AbortSignal.timeout(opts.timeoutMs ?? 60_000);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.server}${urlPath}`, { method: "POST", headers, body: text, signal });
    } catch (err) {
      throw new NetworkError(err);
    }
    let data: any = null;
    try {
      data = await res.json();
    } catch (err) {
      if (res.ok) throw new NetworkError(err);
    }
    if (!res.ok) throw new ServerError(res.status, typeof data?.error === "string" ? data.error : "");
    return data as T;
  }
}
