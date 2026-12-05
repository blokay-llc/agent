import { randomUUID } from "crypto";

export const uuidv4 = () => randomUUID();

export function humanFileSize(bytes: number, si = false, dp = 1) {
  const thresh = si ? 1000 : 1024;

  if (Math.abs(bytes) < thresh) {
    return bytes + " B";
  }

  const units = si
    ? ["kB", "MB", "GB", "TB", "PB", "EB", "ZB", "YB"]
    : ["KiB", "MiB", "GiB", "TiB", "PiB", "EiB", "ZiB", "YiB"];
  let u = -1;
  const r = 10 ** dp;

  do {
    bytes /= thresh;
    ++u;
  } while (Math.round(Math.abs(bytes) * r) / r >= thresh && u < units.length - 1);

  return bytes.toFixed(dp) + " " + units[u];
}

// Varias sentencias en una consulta (MySQL `SET @x := …; SELECT …`): el driver devuelve un resultado por sentencia
// (ResultSetHeader de los SET + arreglo de filas del SELECT). Se muestra el último conjunto de filas. Las filas de un
// SELECT normal son objetos, nunca arreglos, así que una sola sentencia no entra aquí.
export const lastResultSet = (result: any) => {
  if (!Array.isArray(result) || !result.some(Array.isArray)) return result;
  for (let i = result.length - 1; i >= 0; i--) if (Array.isArray(result[i])) return result[i];
  return result;
};

// Filas -> { header, data } sin copiar cada fila en un objeto acumulado (antes O(filas x columnas) en objetos).
export const table = (result: any[]) => {
  if (!result || !result.length) return { type: "table", content: { data: [], header: [] } };
  const keys = new Set<string>();
  for (const row of result) for (const key in row) keys.add(key);
  const header = Array.from(keys);
  const data = result.map((r) => header.map((h) => r[h] ?? ""));
  return { type: "table", content: { data, header } };
};
