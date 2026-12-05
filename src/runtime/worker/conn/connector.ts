import { humanFileSize } from "../../helpers/functions";
import type { ExecutionContext } from "../context";
import { GuardError, Inspection, statementBody } from "../guard";
import { SshTunnel } from "./tunnel";

export interface ParamsInterface {
  type: string;
  replacements?: any;
  maxMbLimit?: number;
  context?: ExecutionContext | null;
  // Corre en una conexion dedicada y entrega la funcion que cancela la consulta en la BD.
  onCancelable?: (cancel: () => Promise<void>) => void;
  // Con `onCancelable`: entrega la funcion que dice cuantas sentencias del script ya terminaron (solo MySQL).
  onProgress?: (done: () => number) => void;
  // Una sola sentencia dentro de una transaccion de solo lectura (guard de editores).
  readOnly?: boolean;
  // Una sola sentencia (sin el modo de varias sentencias del driver): lo que pasó por EXPLAIN es lo único que corre.
  single?: boolean;
}

// Errores de socket/conexion (no de SQL): la conexion estaba muerta o la BD no responde.
const CONNECTION_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "EPIPE",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
  "PROTOCOL_CONNECTION_LOST",
  "ER_SERVER_SHUTDOWN",
  "57P01", // pg admin_shutdown
  "57P02",
  "57P03",
  "08000",
  "08001",
  "08003",
  "08006",
]);
const CONNECTION_MESSAGES =
  /Connection terminated|not queryable|closed state|Connection lost|SSH connection closed|socket hang up/i;

// Errores en los que la consulta nunca llego a la BD: se puede reenviar aunque escriba.
const NOT_SENT_CODES = new Set(["ECONNREFUSED", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "57P03", "08001"]);
const NOT_SENT_MESSAGES = /closed state|SSH connection closed/i;

export const isConnectionError = (err: any) =>
  Boolean(err) && (CONNECTION_CODES.has(String(err.code)) || CONNECTION_MESSAGES.test(String(err.message || "")));

const isNotSent = (err: any) =>
  Boolean(err) && (NOT_SENT_CODES.has(String(err.code)) || NOT_SENT_MESSAGES.test(String(err.message || "")));

// Lectura pura (una sola sentencia SELECT/SHOW/EXPLAIN/DESCRIBE): repetirla no tiene efectos.
const isReadStatement = (sql: string) => {
  const body = statementBody(sql);
  return /^(select|show|explain|describe|desc)\b/i.test(body) && !body.includes(";");
};

export default abstract class ConnectorSQL {
  datasource: any;
  dialect: string;
  pool: any;
  public status: string;
  protected tunnel: SshTunnel | null = null;
  // Refresco del token IAM (vence a los 15 min): cada conexión nueva del pool usa el vigente.
  protected iamTimer: NodeJS.Timeout | null = null;

  constructor(datasource: any) {
    this.datasource = datasource;
    this.dialect = datasource.config.database?.dialect || "default";
    this.status = "created";
  }

  protected async createTunnelSSH() {
    const db = this.datasource.config.database;
    const sshOptions: any = {
      host: db.ssh_host,
      port: db.ssh_port || 22,
      username: db.ssh_username || "root",
    };
    if (db.ssh_login_type === "key") {
      sshOptions.privateKey = db.ssh_password;
    } else {
      sshOptions.password = db.ssh_password;
    }
    const tunnel = new SshTunnel(sshOptions, db.host, db.port);
    await tunnel.open();
    this.tunnel = tunnel;
  }

  // Autenticacion IAM de AWS (RDS/Aurora MySQL, MariaDB y PostgreSQL): en vez del password se usa un token firmado
  // con la llave IAM del datasource, valido 15 min. Exige TLS con la CA de RDS.
  get usesIam() {
    return this.datasource.config.database?.auth === "iam";
  }

  protected async iamToken(): Promise<string> {
    const db = this.datasource.config.database;
    const { Signer } = await import("@aws-sdk/rds-signer");
    return new Signer({
      // El host real de la BD (aunque se llegue por un tunel SSH): el token se firma para ese host.
      hostname: db.host,
      port: Number(db.port),
      username: db.username,
      region: db.iam_region,
      credentials: { accessKeyId: db.iam_access_key_id, secretAccessKey: db.iam_secret_access_key },
    }).getAuthToken();
  }

  // CA de Amazon RDS (todas las regiones) para validar el TLS del endpoint.
  protected static rdsCa(): string[] {
    return require("aws-ssl-profiles").ca;
  }

  // Renueva el token cada 10 min y se lo entrega a `apply` (las conexiones nuevas del pool lo toman).
  protected refreshIam(apply: (token: string) => void) {
    if (this.iamTimer) clearInterval(this.iamTimer);
    this.iamTimer = setInterval(() => {
      this.iamToken()
        .then(apply)
        .catch((err) => console.log(`[${this.dialect}] IAM token refresh failed`, err?.message));
    }, 10 * 60 * 1000);
    this.iamTimer.unref();
  }

  // Si la conexion estaba muerta, el pool ya la descarto: un reintento toma una nueva (y el tunel se reabre solo).
  // Solo se reintenta cuando no puede duplicar efectos: lecturas, o errores en los que la consulta no salio.
  protected async withReconnect<T>(sql: string, params: ParamsInterface, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err: any) {
      const read = params.type == "SELECT" && isReadStatement(sql);
      // Host inexistente o que no responde al conectar: reintentar solo duplicaria la espera.
      const unreachable = err?.code === "ENOTFOUND" || /^connect ETIMEDOUT/.test(String(err?.message));
      if (unreachable || !isConnectionError(err) || !(read || isNotSent(err))) throw err;
      console.log(`[${this.dialect}] connection lost (${err.code || err.message}), retrying`);
      return run();
    }
  }

  public abstract query(sql: string, params: ParamsInterface): Promise<any[] | any>;

  public abstract connect(): Promise<void>;

  // Cierra pools y tunel. Lo usan el cambio de config de un datasource y testConnection.
  public async close() {
    this.status = "closed";
    if (this.iamTimer) clearInterval(this.iamTimer);
    this.iamTimer = null;
    this.tunnel?.close();
    this.tunnel = null;
  }

  // Corre `statements` en una transaccion de una conexion dedicada: todas o ninguna. `expected[i]` (si viene) es
  // cuantas filas debe tocar la sentencia i; si toca otra cantidad se revierte todo (p. ej. un UPDATE por PK que
  // afectaria varias filas). Devuelve las filas afectadas de cada una.
  public async transaction(_statements: string[], _expected?: (number | null)[]): Promise<number[]> {
    throw new Error("Dialect not supported");
  }

  protected static checkAffected(index: number, affected: number, expected?: (number | null)[]) {
    const want = expected?.[index];
    if (want != null && affected !== want) {
      throw {
        name: "UNEXPECTED_ROWS",
        message: `Statement ${index + 1} would affect ${affected} rows (expected ${want}); nothing was applied`,
      };
    }
  }

  // Tablas que usa la consulta y si escribe, sin ejecutarla (EXPLAIN). Cada motor lo implementa. Un error de
  // conexion sale tal cual (no como GuardError): no es la consulta la que falla, sino la conexion.
  public async inspect(_sql: string): Promise<Inspection> {
    throw new GuardError("UNSUPPORTED_STATEMENT", "Dialect not supported");
  }

  // `inspect` con un reintento si la conexion estaba muerta (p. ej. la BD cerro una conexion inactiva del pool):
  // EXPLAIN no ejecuta nada, repetirlo es seguro. Si vuelve a fallar, el error de conexion sale como tal.
  public async inspectWithReconnect(sql: string): Promise<Inspection> {
    try {
      return await this.inspect(sql);
    } catch (err: any) {
      if (err instanceof GuardError || !isConnectionError(err)) throw err;
      console.log(`[${this.dialect}] connection lost on inspect (${err.code || err.message}), retrying`);
      return this.inspect(sql);
    }
  }

  static queryHasError(sql: string, rowLength: number, size: number, maxMbLimit: number = 100, maxRows = 1000000) {
    const maxSize = 1024 * 1024 * maxMbLimit;
    if (rowLength > maxRows) {
      return {
        sql: "Too many rows",
        sqlMessage: `You can only return max ${maxRows} rows`,
      };
    }
    if (size > maxSize) {
      return {
        sql: "Query Result Size Limit",
        sqlMessage: `You can only use a maximum of ${humanFileSize(
          maxSize
        )}, you are using ${humanFileSize(size)} in the result of the query "${sql.substring(0, 600)}".`,
      };
    }
  }

  static getSizeObject = (obj: any) => {
    let totalBytes = 0;
    for (const key in obj) {
      const value = obj[key];
      let size = ("" + key).length + 6;
      if (value === null || value === undefined || value === "" || value === 0) {
        size += 0;
      } else if (Buffer.isBuffer(value)) {
        size += value.length;
      } else if (typeof value === "number") {
        size += 8;
      } else if (typeof value === "string") {
        size += Buffer.byteLength(value, "utf8");
      } else if (typeof value === "boolean") {
        size += 1;
      } else if (value instanceof Date) {
        size += 24;
      }

      totalBytes += size;
    }
    return totalBytes;
  };

  // Host y puerto al que conecta el driver: el extremo local del tunel SSH, o el host del datasource (validado en
  // `connection.ts` antes de abrir nada: sin loopback, link-local ni redes privadas).
  get host() {
    if (this.datasource.config?.database.ssh) return "127.0.0.1";
    return this.datasource.config.database.host;
  }

  get port() {
    if (this.datasource.config?.database.ssh) return this.tunnel?.port || 3306;
    return this.datasource.config.database.port;
  }

  get username() {
    return this.datasource.config.database.username;
  }
  get password() {
    return this.datasource.config.database.password;
  }

  get database() {
    return this.datasource.config.database.database;
  }

  get timezone() {
    return this.datasource.config.database.timezone || null;
  }

  public async getSchema(): Promise<{ tables: any[] }> {
    return { tables: [] };
  }

  // Marca en cada columna la llave foranea de una sola columna que la referencia (`references: { table, column }`).
  // Las compuestas se ignoran: un link por una sola columna no identifica el registro. Si falla, el esquema queda igual.
  protected static withReferences(
    tables: Record<string, { columns: any[] }>,
    rows: { constraint: string; table: string; column: string; refTable: string; refColumn: string }[]
  ) {
    const size = new Map<string, number>();
    for (const r of rows) size.set(`${r.table}|${r.constraint}`, (size.get(`${r.table}|${r.constraint}`) || 0) + 1);
    for (const r of rows) {
      if (size.get(`${r.table}|${r.constraint}`) !== 1) continue;
      const column = tables[r.table]?.columns.find((c: any) => c.name === r.column);
      if (column && !column.references) column.references = { table: r.refTable, column: r.refColumn };
    }
  }

  get timeout() {
    return this.datasource.config.database?.timeout || 5 * 60 * 1000;
  }

  // Tope para abrir un socket: el `timeout` del datasource es de consulta (5 min por defecto) y no debe
  // dejar colgada una reconexion.
  get connectTimeout() {
    return Math.min(this.timeout, 20 * 1000);
  }
}
