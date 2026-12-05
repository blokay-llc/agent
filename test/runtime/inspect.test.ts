import { test } from "node:test";
import assert from "node:assert/strict";
import ConnectorSQL from "../../src/runtime/worker/conn/connector";
import { GuardError, Inspection } from "../../src/runtime/worker/guard";

const ok: Inspection = { tables: ["products"], writes: false, columns: [], projection: [], indirect: [] };

// Conector falso: `inspect` lanza los errores de la lista en orden y luego responde.
class Fake extends ConnectorSQL {
  calls = 0;
  constructor(private errors: any[]) {
    super({ config: { database: {} } });
  }
  async query() {
    return [];
  }
  async connect() {}
  async inspect(): Promise<Inspection> {
    const err = this.errors[this.calls++];
    if (err) throw err;
    return ok;
  }
}

const closed = () => new Error("Can't add new command when connection is in closed state");

test("inspect: conexion cerrada → reintenta una vez con otra conexion", async () => {
  const conn = new Fake([closed()]);
  assert.deepEqual(await conn.inspectWithReconnect("SELECT 1"), ok);
  assert.equal(conn.calls, 2);
});

test("inspect: si vuelve a fallar sale el error de conexion, no un GuardError", async () => {
  const conn = new Fake([closed(), closed()]);
  await assert.rejects(conn.inspectWithReconnect("SELECT 1"), (err: any) => !(err instanceof GuardError));
  assert.equal(conn.calls, 2);
});

test("inspect: un GuardError (consulta rechazada) no se reintenta", async () => {
  const conn = new Fake([new GuardError("UNSUPPORTED_STATEMENT", "x")]);
  await assert.rejects(conn.inspectWithReconnect("SELECT 1"), GuardError);
  assert.equal(conn.calls, 1);
});
