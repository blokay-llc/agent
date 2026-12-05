import pool from "../runtime/pool";
import type { Runtime } from "./jobs";

/** El runtime real: un proceso hijo aislado por empresa (isolated-vm + pools de BD persistentes). */
export const poolRuntime: Runtime = {
  execute: (businessId, memory, params) => pool.createProcess(businessId, memory).execute(params),
  executeSql: (businessId, memory, params) => pool.createProcess(businessId, memory).executeSql(params),
  executeTransaction: (businessId, memory, params) => pool.createProcess(businessId, memory).executeTransaction(params),
  cancelSql: async (businessId, params) => pool.get(businessId)?.cancelSql(params) ?? { cancelled: false },
  progressSql: async (businessId, params) => pool.get(businessId)?.progressSql(params) ?? { done: null },
  testConnection: (businessId, memory, params) => pool.createProcess(businessId, memory).testConnection(params),
  blockLogs: (businessId, memory, params) => pool.createProcess(businessId, memory).blockLogs(params),
};

export const stopRuntime = () => pool.killAll();

/**
 * Tras recargar agent.yaml: cierra los procesos hijos libres y los ocupados apenas terminen, así lo siguiente corre
 * con el nuevo `allow.fetch` y las nuevas contraseñas. Lo que estaba corriendo no se corta.
 */
export function recycleRuntime(businessIds = [...((pool as any).pool as Map<string, unknown>).keys()]) {
  for (const id of businessIds) {
    const item = pool.get(id);
    if (!item) continue;
    if (!item.busy()) {
      pool.delete(id);
      continue;
    }
    const timer = setInterval(() => {
      const current = pool.get(id);
      if (current !== item) return clearInterval(timer);
      if (!item.busy()) {
        clearInterval(timer);
        pool.delete(id);
      }
    }, 1000);
    timer.unref();
  }
}
