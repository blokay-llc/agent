import fs from "fs";
import path from "path";

// Aislamiento del proceso hijo de cada business (ver pool.ts).

// Variables que llegan a los hijos, que corren código de los clientes. Lo demás del entorno del executor (secretos,
// credenciales, config) no se hereda.
const CHILD_ENV = ["PATH", "NODE_ENV", "NODE_OPTIONS", "TZ", "LANG", "LD_LIBRARY_PATH", "EXECUTOR_TMP_DIR", "EXECUTOR_ALLOW_PRIVATE_HOSTS", "BLOKAY_FETCH_ALLOW"];

export const childEnv = (extra: Record<string, string>, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {};
  for (const key of CHILD_ENV) if (source[key] !== undefined) env[key] = source[key];
  return { ...env, ...extra };
};

// Con `EXECUTOR_UID_ISOLATION=1` (producción, Linux) cada business corre con su propio usuario del sistema: un
// proceso no puede leer los archivos ni el /proc de otro business, ni los del executor o la API. Los uids no tienen
// entrada en /etc/passwd; viven por encima de 1.000.000 para no chocar con usuarios reales. Es función del id (no se
// reparte en orden): el mismo business tiene siempre el mismo uid y conserva sus archivos entre reinicios.
export const UID_BASE = 1_000_000;
const UID_SPAN = 1_000_000_000;

export const uidIsolation = (source: NodeJS.ProcessEnv = process.env) => source.EXECUTOR_UID_ISOLATION === "1";

export const businessUid = (businessId: string | number): number => {
  // FNV-1a de 32 bits.
  let hash = 0x811c9dc5;
  for (const ch of String(businessId)) {
    hash ^= ch.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return UID_BASE + (hash % UID_SPAN);
};

// `setpriv` cambia a ese uid sin grupos y deja al proceso sin ninguna capability (el executor solo tiene
// CAP_SETUID/CAP_SETGID para poder hacerlo; el hijo no las hereda).
export const asBusinessUser = (uid: number, command: string, args: string[]) => ({
  command: "setpriv",
  args: [
    `--reuid=${uid}`,
    `--regid=${uid}`,
    "--clear-groups",
    "--inh-caps=-all",
    "--ambient-caps=-all",
    "--",
    command,
    ...args,
  ],
});

// Carpeta de trabajo de los hijos (logs de los bloques, heap snapshots). Con uids distintos por business, la
// carpeta es de escritura general con sticky bit y cada archivo se crea 0600: nadie lee ni borra los de otro.
export const tmpDir = () => process.env.EXECUTOR_TMP_DIR || path.join(__dirname, "../../tmp");

export const prepareTmpDir = () => {
  const blocks = path.join(tmpDir(), "blocks");
  fs.mkdirSync(blocks, { recursive: true });
  for (const dir of [tmpDir(), blocks]) {
    try {
      fs.chmodSync(dir, 0o1777);
    } catch {
      // No es nuestra (desarrollo con la carpeta de otro usuario): se usa como esté.
    }
  }
};

// Dueño (uid) del socket que se conectó desde 127.0.0.1:`peerPort` a nuestro puerto `listenPort`, según el texto de
// /proc/net/tcp. null si no se encuentra. Los túneles SSH escuchan en loopback: sin esto, el hijo de otro business
// podría entrar al túnel (y a la red) del cliente de este.
export const peerUidOf = (procNetTcp: string, peerPort: number, listenPort: number): number | null => {
  const hex = (port: number) => port.toString(16).toUpperCase().padStart(4, "0");
  const local = `0100007F:${hex(peerPort)}`;
  const remote = `0100007F:${hex(listenPort)}`;
  for (const line of procNetTcp.split("\n")) {
    const cols = line.trim().split(/\s+/);
    if (cols[1] === local && cols[2] === remote) return Number(cols[7]);
  }
  return null;
};

// ¿Puede esta conexión entrar al túnel? Sin aislamiento por uid (desarrollo) todas; con él, solo las del mismo usuario.
export const sameUserPeer = (peerPort: number | undefined, listenPort: number): boolean => {
  if (!uidIsolation()) return true;
  if (!peerPort) return false;
  try {
    return peerUidOf(fs.readFileSync("/proc/net/tcp", "utf8"), peerPort, listenPort) === process.getuid?.();
  } catch {
    return false;
  }
};
