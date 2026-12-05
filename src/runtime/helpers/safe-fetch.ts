import { lookup } from "dns/promises";
import { lookup as lookupCb, type LookupAddress } from "dns";
import { isIP } from "net";
import { Agent, fetch as undiciFetch } from "undici";

// `fetch` del código de los bloques dentro del agente. Por defecto no llega a loopback, a link-local (metadata de la
// nube, 169.254.169.254), a 0.0.0.0 ni a redes privadas: el agente vive en la red del cliente y el código no debería
// poder tantearla. Con `allow.fetch` en agent.yaml (`BLOKAY_FETCH_ALLOW`, hosts separados por coma; `*.dominio`
// acepta subdominios) solo se puede llamar a esos hosts, aunque sean internos; link-local sigue bloqueado siempre.
// Cada redirección se vuelve a validar. El host de un datasource no pasa por aquí: lo pone el cliente en agent.yaml.

const MAX_REDIRECTS = 20;

/** El host no está en `allow.fetch` del agent.yaml. */
export class FetchNotAllowedError extends Error {
  constructor(host: string) {
    super(`Requests to ${host} are not allowed by this agent (allow.fetch in agent.yaml)`);
    this.name = "FETCH_NOT_ALLOWED";
  }
}

/** Hosts de `allow.fetch`; null = sin lista (internet pública sí, redes internas no). */
export function fetchAllowList(source: NodeJS.ProcessEnv = process.env): string[] | null {
  const raw = source.BLOKAY_FETCH_ALLOW;
  if (raw === undefined) return null;
  return raw.split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
}

export function hostInList(host: string, list: string[]): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  return list.some((entry) => (entry.startsWith("*.") ? h.endsWith(entry.slice(1)) && h !== entry.slice(2) : h === entry));
}

const linkLocal = (address: string) => {
  const ip = address.toLowerCase().replace(/^\[|\]$/g, "");
  return /^169\.254\./.test(ip) || /^fe[89ab][0-9a-f]:/.test(ip) || /^::ffff:(?:0:)?(?:169\.254\.|a9fe:)/.test(ip);
};

export class BlockedHostError extends Error {
  constructor(host: string) {
    super(`Requests to ${host} are not allowed (internal or private address)`);
    this.name = "BLOCKED_HOST";
  }
}

// Redes privadas bloqueadas para el fetch de los bloques (en el agente, siempre salvo `allow.fetch`).
export const blocksPrivate = () => process.env.EXECUTOR_ALLOW_PRIVATE_HOSTS !== "1";

function ipv4Blocked(ip: string, priv: boolean) {
  const [a, b] = ip.split(".").map(Number);
  if (a === 127 || a === 0 || (a === 169 && b === 254)) return true;
  // Multicast y reservadas (224.0.0.0/3).
  if (a >= 224) return true;
  if (!priv) return false;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

export function isBlockedAddress(address: string, priv = blocksPrivate()) {
  const ip = address.toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
  const kind = isIP(ip);
  if (kind === 4) return ipv4Blocked(ip, priv);
  if (kind !== 6) return false;
  if (ip === "::" || ip === "::1") return true;
  // IPv4 mapeada (::ffff:127.0.0.1 o ::ffff:7f00:1).
  const mapped = ip.match(/^::ffff:(?:0:)?(.+)$/);
  if (mapped) {
    const rest = mapped[1];
    if (isIP(rest) === 4) return ipv4Blocked(rest, priv);
    const parts = rest.split(":");
    if (parts.length === 2) {
      const hi = parseInt(parts[0], 16);
      return ipv4Blocked(`${hi >> 8}.${hi & 255}.0.0`, priv);
    }
  }
  // fe80::/10 link-local, ff00::/8 multicast y (en producción) fc00::/7 locales únicas.
  if (/^fe[89ab][0-9a-f]:/.test(ip) || /^ff[0-9a-f]{2}:/.test(ip)) return true;
  return priv && /^f[cd][0-9a-f]{2}:/.test(ip);
}

// Rechaza el host si es (o resuelve a) una dirección bloqueada. Un nombre que no resuelve pasa aquí, pero la conexión
// de `safeFetch` resuelve con `pinnedLookup`, que valida otra vez la dirección a la que de verdad se conecta.
export async function assertHostAllowed(hostname: string) {
  const host = hostname.trim().replace(/^\[|\]$/g, "");
  if (!host) throw new BlockedHostError(hostname);
  if (isIP(host)) {
    if (isBlockedAddress(host)) throw new BlockedHostError(hostname);
    return;
  }
  // `localhost` resuelve a loopback sin depender del resolver del servidor.
  if (/^(localhost|.*\.localhost)$/i.test(host)) throw new BlockedHostError(hostname);
  let addresses: { address: string }[];
  try {
    addresses = await lookup(host, { all: true, verbatim: true });
  } catch {
    return;
  }
  if (addresses.some((a) => isBlockedAddress(a.address))) throw new BlockedHostError(hostname);
}

// Con `allow.fetch`: solo esos hosts (internos incluidos), nunca link-local. Sin lista: el filtro general.
async function assertAllowed(url: URL) {
  const list = fetchAllowList();
  if (list === null) return assertHostAllowed(url.hostname);
  if (!hostInList(url.hostname, list)) throw new FetchNotAllowedError(url.hostname);
  if (linkLocal(url.hostname)) throw new BlockedHostError(url.hostname);
  try {
    const addresses = isIP(url.hostname.replace(/^\[|\]$/g, "")) ? [] : await lookup(url.hostname, { all: true, verbatim: true });
    if (addresses.some((a) => linkLocal(a.address))) throw new BlockedHostError(url.hostname);
  } catch (err) {
    if (err instanceof BlockedHostError) throw err;
  }
}

// Resolución que usa la conexión del fetch: valida cada dirección en el mismo momento en que se conecta, así un DNS
// que primero responde una IP pública y luego una interna (DNS rebinding) no llega a la interna.
export function pinnedLookup(hostname: string, options: any, callback: (...args: any[]) => void) {
  lookupCb(hostname, { ...options, all: true, verbatim: true }, (err, addresses: LookupAddress[]) => {
    if (err) return callback(err);
    const list = fetchAllowList();
    const bad = addresses.find((a) => (list === null ? isBlockedAddress(a.address) : linkLocal(a.address)));
    if (bad || !addresses.length) return callback(new BlockedHostError(hostname));
    if (options?.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
}

const dispatcher = new Agent({ connect: { lookup: pinnedLookup as any } });

export async function safeFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
  let url = new URL(String(input));
  let opts: RequestInit = { ...init };
  const follow = (init.redirect ?? "follow") === "follow";
  for (let hop = 0; ; hop++) {
    await assertAllowed(url);
    const res = (await undiciFetch(url, { ...(opts as any), redirect: "manual", dispatcher })) as unknown as Response;
    const location = res.headers.get("location");
    if (!follow || res.status < 300 || res.status >= 400 || !location) return res;
    if (hop >= MAX_REDIRECTS) throw new TypeError("fetch failed: too many redirects");
    // Como fetch: 303 (y 301/302 tras un POST) pasan a GET sin cuerpo.
    const method = (opts.method || "GET").toUpperCase();
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
      opts = { ...opts, method: method === "HEAD" ? "HEAD" : "GET", body: undefined };
    }
    url = new URL(location, url);
  }
}
