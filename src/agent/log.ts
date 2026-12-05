import fs from "fs";
import path from "path";

/**
 * Log del agente en JSON por línea. Va a stdout (journald con systemd) y, si `log.file` está en agent.yaml, también a
 * ese archivo: es el registro propio del cliente de cada ejecución (hora, operación, datasource, bloque/monitor o SQL,
 * filas, duración). Nunca guarda contraseñas ni las filas.
 */
type Level = "debug" | "info" | "warn" | "error";

let file: fs.WriteStream | null = null;
const debugEnabled = process.env.BLOKAY_AGENT_DEBUG === "1";

export function openLogFile(target: string | null) {
  file?.end();
  file = null;
  if (!target) return;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  file = fs.createWriteStream(target, { flags: "a", mode: 0o640 });
  file.on("error", (err) => write("warn", { err: err.message, file: target }, "log file error", false));
}

function write(level: Level, fields: Record<string, unknown>, msg: string, toFile = true) {
  if (level === "debug" && !debugEnabled) return;
  const line = JSON.stringify({ time: new Date().toISOString(), level, msg, ...fields });
  (level === "error" || level === "warn" ? process.stderr : process.stdout).write(line + "\n");
  if (toFile && file) file.write(line + "\n");
}

export const log = {
  debug: (fields: Record<string, unknown>, msg: string) => write("debug", fields, msg),
  info: (fields: Record<string, unknown>, msg: string) => write("info", fields, msg),
  warn: (fields: Record<string, unknown>, msg: string) => write("warn", fields, msg),
  error: (fields: Record<string, unknown>, msg: string) => write("error", fields, msg),
};

export const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));
