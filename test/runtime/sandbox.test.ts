import { test } from "node:test";
import assert from "node:assert/strict";
import { UID_BASE, asBusinessUser, businessUid, childEnv, peerUidOf, uidIsolation } from "../../src/runtime/helpers/sandbox";

test("childEnv: solo pasa lo permitido, nunca secretos del executor", () => {
  const env = childEnv(
    { business: "7", memoryLimit: "256" },
    { PATH: "/usr/bin", NODE_ENV: "production", EXECUTOR_SECRET: "x", AWS_SECRET_ACCESS_KEY: "y", DATABASE_URL: "z" }
  );
  assert.deepEqual(env, { PATH: "/usr/bin", NODE_ENV: "production", business: "7", memoryLimit: "256" });
});

test("businessUid: estable, por encima de los usuarios reales y distinto entre businesses", () => {
  assert.equal(businessUid("42"), businessUid(42));
  assert.ok(businessUid("42") >= UID_BASE);
  assert.ok(businessUid("zzz") < 4_294_967_294);
  const uids = new Set(Array.from({ length: 5000 }, (_, i) => businessUid(i)));
  assert.equal(uids.size, 5000);
});

test("asBusinessUser: cambia de uid sin grupos ni capabilities", () => {
  const run = asBusinessUser(1000042, "/usr/bin/node", ["--max-old-space-size=128", "worker.js"]);
  assert.equal(run.command, "setpriv");
  assert.deepEqual(run.args, [
    "--reuid=1000042",
    "--regid=1000042",
    "--clear-groups",
    "--inh-caps=-all",
    "--ambient-caps=-all",
    "--",
    "/usr/bin/node",
    "--max-old-space-size=128",
    "worker.js",
  ]);
});

test("uidIsolation: solo con EXECUTOR_UID_ISOLATION=1", () => {
  assert.equal(uidIsolation({}), false);
  assert.equal(uidIsolation({ EXECUTOR_UID_ISOLATION: "1" }), true);
});

test("peerUidOf: busca el dueño de la conexión local en /proc/net/tcp", () => {
  const table = [
    "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
    "   0: 0100007F:8231 0100007F:C350 01 00000000:00000000 00:00000000 00000000 1000042        0 123 1 0",
    "   1: 0100007F:C350 0100007F:8231 01 00000000:00000000 00:00000000 00000000   997        0 124 1 0",
  ].join("\n");
  assert.equal(peerUidOf(table, 0x8231, 0xc350), 1000042);
  assert.equal(peerUidOf(table, 0x1111, 0xc350), null);
});
