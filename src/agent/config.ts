import fs from "fs";
import { parse } from "yaml";

/**
 * `agent.yaml`: lo que este agente atiende y sus reglas. Vive solo en esta máquina; Blokay no lo puede leer ni cambiar.
 * Ver agent.example.yaml.
 */

export const OPERATIONS = ["select", "insert", "update", "delete", "ddl"] as const;
export type Operation = (typeof OPERATIONS)[number];

export const ENGINES: Record<string, string> = {
  postgres: "postgresql",
  postgresql: "postgresql",
  mysql: "mysql",
  mariadb: "mariadb",
  mssql: "mssql",
  sqlserver: "mssql",
  oracle: "oracle",
};

const DEFAULT_PORTS: Record<string, number> = { postgresql: 5432, mysql: 3306, mariadb: 3306, mssql: 1433, oracle: 1521 };

export type Rules = {
  /** Operaciones SQL permitidas (las demás se rechazan aunque Blokay las pida). */
  operations: Operation[];
  /** Tablas que no se pueden usar. */
  blockedTables: string[];
  /** Tabla → columnas que nunca salen sin enmascarar. */
  mask: Record<string, string[]>;
  /** SQL suelto desde Blokay (editor, asistente, MCP). false = solo bloques y monitors. */
  directSql: boolean;
  maxRows: number;
  timeoutSeconds: number;
};

/** Conexión a la base, en el formato del runtime. */
export type Database = {
  dialect: string;
  host: string;
  port: number;
  username: string;
  password: string;
  database: string;
  timezone?: string;
};

export type Connection = {
  datasource: number;
  engine: string;
  database: Database;
  sandbox: Database | null;
  rules: Rules;
};

export type AgentConfig = {
  name: string | null;
  server: string;
  /** Hosts a los que puede llamar el código de los bloques; null = internet pública sí, redes internas no; [] = ninguno. */
  fetch: string[] | null;
  approveNewVersions: boolean;
  logFile: string | null;
  connections: Connection[];
  /** Problemas que no impiden arrancar (p. ej. falta la contraseña de una conexión): se registran y se omite esa conexión. */
  warnings: string[];
};

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export const DEFAULT_SERVER = "https://app.blokay.com";
export const DEFAULT_RULES: Rules = {
  operations: ["select"],
  blockedTables: [],
  mask: {},
  directSql: true,
  maxRows: 50_000,
  timeoutSeconds: 60,
};

const isObject = (v: unknown): v is Record<string, any> => Boolean(v) && typeof v === "object" && !Array.isArray(v);

const stringList = (value: unknown, field: string): string[] => {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new ConfigError(`${field} must be a list`);
  return value.map((v) => String(v).trim()).filter(Boolean);
};

/** `mask` acepta una lista `tabla.columna` o un mapa `tabla: [columnas]`. */
const parseMask = (value: unknown, field: string): Record<string, string[]> => {
  if (value == null) return {};
  const out: Record<string, string[]> = {};
  const add = (table: string, column: string) => {
    const t = table.trim().toLowerCase();
    const c = column.trim().toLowerCase();
    if (!t || !c) throw new ConfigError(`${field}: "${table}.${column}" is not table.column`);
    (out[t] ??= []).includes(c) || out[t].push(c);
  };
  if (Array.isArray(value)) {
    for (const item of value) {
      const text = String(item);
      const dot = text.lastIndexOf(".");
      if (dot <= 0) throw new ConfigError(`${field}: "${text}" must be table.column`);
      add(text.slice(0, dot), text.slice(dot + 1));
    }
    return out;
  }
  if (isObject(value)) {
    for (const [table, cols] of Object.entries(value)) for (const c of stringList(cols, `${field}.${table}`)) add(table, c);
    return out;
  }
  throw new ConfigError(`${field} must be a list of table.column`);
};

const positive = (value: unknown, field: string, fallback: number) => {
  if (value == null) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new ConfigError(`${field} must be a positive integer`);
  return n;
};

/** Reglas de una conexión: las de `defaults` y encima las suyas. */
function parseRules(node: Record<string, any>, base: Rules, field: string): Rules {
  const allow = isObject(node.allow) ? node.allow : {};
  const limits = isObject(node.limits) ? node.limits : {};
  let operations = base.operations;
  if (allow.operations != null) {
    const list = stringList(allow.operations, `${field}.allow.operations`).map((o) => o.toLowerCase());
    for (const op of list) {
      if (!OPERATIONS.includes(op as Operation)) {
        throw new ConfigError(`${field}.allow.operations: "${op}" is not one of ${OPERATIONS.join(", ")}`);
      }
    }
    operations = list as Operation[];
  }
  const mask = { ...base.mask };
  for (const [t, cols] of Object.entries(parseMask(node.mask, `${field}.mask`))) mask[t] = [...new Set([...(mask[t] ?? []), ...cols])];
  return {
    operations,
    blockedTables: [...new Set([...base.blockedTables, ...stringList(allow.blocked_tables, `${field}.allow.blocked_tables`)])],
    mask,
    directSql: allow.direct_sql == null ? base.directSql : allow.direct_sql === true,
    maxRows: positive(limits.max_rows, `${field}.limits.max_rows`, base.maxRows),
    timeoutSeconds: positive(limits.timeout_seconds, `${field}.limits.timeout_seconds`, base.timeoutSeconds),
  };
}

/** Variable con la contraseña de un datasource si `password_env` no dice otra. */
export const passwordEnvOf = (datasource: number, sandbox = false) =>
  `BLOKAY_DS_${datasource}${sandbox ? "_SANDBOX" : ""}_PASSWORD`;

/** `postgres://usuario@host:5432/base` → conexión del runtime. La contraseña sale del entorno, nunca del archivo. */
export function parseDatabaseUrl(url: string, password: string, field: string, timezone?: string): Database {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ConfigError(`${field}: "${url}" is not a valid URL (postgres://user@host:5432/db)`);
  }
  const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
  const dialect = ENGINES[scheme];
  if (!dialect) throw new ConfigError(`${field}: unsupported engine "${scheme}" (${Object.keys(ENGINES).join(", ")})`);
  if (parsed.password) {
    throw new ConfigError(`${field}: do not put the password in agent.yaml; use the environment variable instead`);
  }
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  if (!parsed.hostname) throw new ConfigError(`${field}: missing host`);
  if (!parsed.username) throw new ConfigError(`${field}: missing user`);
  return {
    dialect,
    host: parsed.hostname.replace(/^\[|\]$/g, ""),
    port: parsed.port ? Number(parsed.port) : DEFAULT_PORTS[dialect],
    username: decodeURIComponent(parsed.username),
    password,
    database,
    ...(timezone ? { timezone } : {}),
  };
}

export function parseConfig(text: string, env: NodeJS.ProcessEnv = process.env): AgentConfig {
  let root: unknown;
  try {
    root = parse(text) ?? {};
  } catch (err: any) {
    throw new ConfigError(`agent.yaml is not valid YAML: ${err?.message ?? err}`);
  }
  if (!isObject(root)) throw new ConfigError("agent.yaml must be a mapping");
  const defaults = isObject(root.defaults) ? root.defaults : {};
  const base = parseRules(defaults, DEFAULT_RULES, "defaults");
  const fetchAllow =
    defaults.allow?.fetch == null ? null : stringList(defaults.allow.fetch, "defaults.allow.fetch").map((h) => h.toLowerCase());
  const warnings: string[] = [];
  const connections: Connection[] = [];
  const seen = new Set<number>();
  const list = root.connections ?? [];
  if (!Array.isArray(list)) throw new ConfigError("connections must be a list");
  list.forEach((node: unknown, index: number) => {
    const field = `connections[${index}]`;
    if (!isObject(node)) throw new ConfigError(`${field} must be a mapping`);
    const datasource = Number(node.datasource);
    if (!Number.isInteger(datasource) || datasource <= 0) {
      throw new ConfigError(`${field}.datasource must be the numeric datasource id shown in Blokay`);
    }
    if (seen.has(datasource)) throw new ConfigError(`${field}: datasource ${datasource} is listed twice`);
    seen.add(datasource);
    if (typeof node.database !== "string") throw new ConfigError(`${field}.database must be a URL`);
    const timezone = typeof node.timezone === "string" ? node.timezone : undefined;
    // Las reglas se validan aunque falte la contraseña: un error en ellas se ve al instante.
    const rules = parseRules(node, base, field);
    const passwordEnv = typeof node.password_env === "string" ? node.password_env : passwordEnvOf(datasource);
    const password = env[passwordEnv];
    // Sin contraseña igual se valida la URL (un error de formato se ve al instante).
    const database = parseDatabaseUrl(node.database, password ?? "", `${field}.database`, timezone);
    if (password === undefined) {
      warnings.push(`datasource ${datasource}: environment variable ${passwordEnv} is not set; connection skipped`);
      return;
    }
    let sandbox: Database | null = null;
    if (isObject(node.sandbox) && typeof node.sandbox.database === "string") {
      const sandboxEnv = typeof node.sandbox.password_env === "string" ? node.sandbox.password_env : passwordEnvOf(datasource, true);
      const sandboxPassword = env[sandboxEnv];
      const parsed = parseDatabaseUrl(node.sandbox.database, sandboxPassword ?? "", `${field}.sandbox.database`, timezone);
      if (parsed.dialect !== database.dialect) throw new ConfigError(`${field}.sandbox: engine must match the main connection`);
      if (sandboxPassword === undefined) warnings.push(`datasource ${datasource}: ${sandboxEnv} is not set; sandbox skipped`);
      else sandbox = parsed;
    }
    connections.push({ datasource, engine: database.dialect, database, sandbox, rules });
  });
  const log = isObject(root.log) ? root.log : {};
  return {
    name: typeof root.name === "string" && root.name.trim() ? root.name.trim().slice(0, 100) : null,
    server: typeof root.server === "string" && root.server ? root.server.replace(/\/+$/, "") : DEFAULT_SERVER,
    fetch: fetchAllow,
    approveNewVersions: (root.approve_new_versions ?? defaults.approve_new_versions) === true,
    logFile: typeof log.file === "string" && log.file ? log.file : null,
    connections,
    warnings,
  };
}

/**
 * Variables de un archivo `KEY=valor` (el `EnvironmentFile` de systemd). Al arrancar no pisa las que ya existen; al
 * recargar (`override`) sí, para que una contraseña rotada en agent.env aplique con `systemctl reload`.
 */
export function loadEnvFile(file: string, env: NodeJS.ProcessEnv = process.env, override = false) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!match || line.trim().startsWith("#")) continue;
    let value = match[2];
    if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
    if (override || env[match[1]] === undefined) env[match[1]] = value;
  }
}

export function readConfig(file: string, env: NodeJS.ProcessEnv = process.env): AgentConfig {
  if (!fs.existsSync(file)) throw new ConfigError(`${file} not found`);
  return parseConfig(fs.readFileSync(file, "utf8"), env);
}
