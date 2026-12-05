import type Connector from "./conn/connector";

export interface DatasourceInterface {
  id?: number;
  businessId: number;
  workspaceId: number;
  name: string;
  config: any;
  // Conexion sandbox (llave sandbox): mismo id que el de produccion, pero su propio pool.
  environment?: "sandbox";
  // Sin conexion sandbox: falla si el bloque lo usa.
  unavailable?: string;
  // Operaciones bloqueadas ("select" | "insert" | "update" | "delete" | "ddl") para todo SQL del usuario.
  blockedOperations?: string[];
}

type ConnectorClass = new (ds: DatasourceInterface) => Connector;

// Cada driver se carga al primer uso: un business que solo usa MySQL no carga pg (ni ssh2 sin tuneles).
const DIALECTS: Record<string, () => Promise<ConnectorClass>> = {
  mysql: async () => (await import("./conn/mysql")).default,
  // MariaDB (y Aurora MySQL) hablan el mismo protocolo: mismo driver.
  mariadb: async () => (await import("./conn/mysql")).default,
  postgresql: async () => (await import("./conn/pg")).default,
  mssql: async () => (await import("./conn/mssql")).default,
  oracle: async () => (await import("./conn/oracle")).default,
};

// Un connector (pool persistente) por datasource. Las llamadas concurrentes comparten la misma promesa de
// conexion; si falla se olvida y la siguiente llamada reintenta. Si cambia la config se cierra el anterior.
type Entry = { configKey: string; promise: Promise<Connector> };
const connections = new Map<string | number, Entry>();

const configKey = (ds: DatasourceInterface) => JSON.stringify(ds.config?.database ?? null);
// Sin id (datasource sin guardar) se identifica por su config.
const cacheKey = (ds: DatasourceInterface, key: string) =>
  ds.id == null ? `config:${key}` : ds.environment === "sandbox" ? `sandbox:${ds.id}` : ds.id;

async function create(ds: DatasourceInterface): Promise<Connector> {
  const dialect = ds?.config?.database?.dialect;
  const load = DIALECTS[dialect];
  if (!load) {
    throw new Error("No dialect found");
  }
  // En el agente el host de la BD lo pone el cliente en su agent.yaml (puede ser localhost o una IP interna): no se
  // filtra como en la nube.
  const conn = new (await load())(ds);
  try {
    await conn.connect();
  } catch (err) {
    conn.close().catch(() => {});
    throw err;
  }
  return conn;
}

const dispose = (entry: Entry) => {
  entry.promise.then((conn) => conn.close()).catch(() => {});
};

export const getConnection = (ds: DatasourceInterface): Promise<Connector> => {
  const key = configKey(ds);
  const id = cacheKey(ds, key);
  const current = connections.get(id);
  if (current?.configKey === key) return current.promise;
  if (current) dispose(current);

  const entry: Entry = { configKey: key, promise: create(ds) };
  connections.set(id, entry);
  entry.promise.catch(() => {
    if (connections.get(id) === entry) connections.delete(id);
  });
  return entry.promise;
};

// Datasource guardado: usa (o abre) su pool persistente. Sin id (probar credenciales antes de guardar):
// conexion de un solo uso que se cierra al terminar, para no dejar pools ni tuneles huerfanos.
export const withConnection = async <T>(ds: DatasourceInterface, use: (conn: Connector) => Promise<T>) => {
  if (ds?.id) return use(await getConnection(ds));
  const conn = await create(ds);
  try {
    return await use(conn);
  } finally {
    conn.close().catch(() => {});
  }
};
