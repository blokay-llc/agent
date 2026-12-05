import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import { tmpDir } from "./sandbox";

// Logs de console.* de cada bloque: una linea JSON por llamada en tmp/blocks/new-<blockId>.txt.
const LOGS_DIR = path.join(tmpDir(), "blocks");
// Al abrir un archivo que supera MAX se recorta a sus ultimos KEEP bytes (antes crecia sin limite).
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const KEEP_BYTES = 256 * 1024;
const MAX_ARG_CHARS = 1000;
const MAX_LINE_CHARS = 10000;

// Solo [A-Za-z0-9_-]: el id viene del body de la petición y no puede salir de LOGS_DIR (`../`).
const logPath = (blockId: string | number) =>
  path.join(LOGS_DIR, `new-${String(blockId).replace(/[^\w-]/g, "")}.txt`);

let dirReady = false;
const ensureDir = () => {
  if (!dirReady) {
    fs.mkdirSync(LOGS_DIR, { recursive: true });
    dirReady = true;
  }
};

function trimIfLarge(file: string) {
  let size = 0;
  // Todo sobre el mismo descriptor: el archivo que se mide es el que se recorta.
  let fd: number;
  try {
    fd = fs.openSync(file, "r+");
  } catch {
    return;
  }
  try {
    size = fs.fstatSync(fd).size;
    if (size <= MAX_FILE_BYTES) return;
    const buf = Buffer.alloc(KEEP_BYTES);
    fs.readSync(fd, buf, 0, KEEP_BYTES, size - KEEP_BYTES);
    const tail = buf.subarray(buf.indexOf(10) + 1);
    fs.ftruncateSync(fd, 0);
    fs.writeSync(fd, tail, 0, tail.length, 0);
  } finally {
    fs.closeSync(fd);
  }
}

// El archivo se abre en el primer log: los bloques que no loguean no abren nada.
export class BlockLog {
  private stream: fs.WriteStream | null = null;

  constructor(private blockId: string | number) {}

  write(type: string, args: any[]) {
    args = args.map((arg) =>
      typeof arg == "string" && arg.length > MAX_ARG_CHARS ? arg.substring(0, MAX_ARG_CHARS) : arg
    );
    const timestamp = new Date().toISOString();
    let line: string;
    try {
      line = JSON.stringify({ timestamp, type, args });
    } catch {
      line = JSON.stringify({ timestamp, type, args: args.map((a) => String(a)) });
    }
    if (line.length > MAX_LINE_CHARS) {
      line = JSON.stringify({ timestamp, type, args: [JSON.stringify(args).substring(0, MAX_LINE_CHARS)] });
    }
    try {
      this.open().write(line + "\n");
    } catch (err: any) {
      console.log(`Error writing console blockId "${this.blockId}"`, err?.message);
    }
  }

  private open() {
    if (!this.stream) {
      ensureDir();
      const file = logPath(this.blockId);
      trimIfLarge(file);
      this.stream = fs.createWriteStream(file, { flags: "a", mode: 0o600 });
      this.stream.on("error", (err) => console.log(`Log stream error blockId "${this.blockId}"`, err.message));
    }
    return this.stream;
  }

  close() {
    this.stream?.end();
    this.stream = null;
  }
}

// Ultimas `maxLine` lineas leyendo el final del archivo por bloques (antes un read de 1 byte por caracter).
export const readLogs = async (blockId: string, maxLine: number) => {
  let fh: fsp.FileHandle;
  try {
    fh = await fsp.open(logPath(blockId), "r");
  } catch {
    return [];
  }
  try {
    const { size } = await fh.stat();
    const chunks: Buffer[] = [];
    let pos = size;
    let newlines = 0;
    while (pos > 0 && newlines <= maxLine) {
      const len = Math.min(64 * 1024, pos);
      pos -= len;
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, pos);
      chunks.unshift(buf);
      for (let i = buf.indexOf(10); i !== -1; i = buf.indexOf(10, i + 1)) newlines++;
    }
    let lines = Buffer.concat(chunks).toString("utf8").split("\n");
    if (pos > 0) lines.shift(); // primera linea incompleta
    lines = lines.filter((l) => l.trim()).slice(-maxLine);
    return lines.map((row) => {
      try {
        return JSON.parse(row);
      } catch {
        return null;
      }
    });
  } finally {
    await fh.close();
  }
};
