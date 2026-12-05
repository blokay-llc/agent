import { test } from "node:test";
import assert from "node:assert/strict";
import { BlockedHostError, assertHostAllowed, hostInList, isBlockedAddress, safeFetch } from "../../src/runtime/helpers/safe-fetch";

test("isBlockedAddress: loopback, link-local y 0.0.0.0 bloqueadas; privadas y públicas no", () => {
  for (const ip of ["127.0.0.1", "127.1.2.3", "0.0.0.0", "169.254.169.254", "::1", "::", "[::1]", "fe80::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe"]) {
    assert.equal(isBlockedAddress(ip), true, ip);
  }
  for (const ip of ["10.0.0.5", "192.168.1.1", "172.16.0.1", "8.8.8.8", "2001:4860:4860::8888", "example.com"]) {
    assert.equal(isBlockedAddress(ip, false), false, ip);
  }
});

test("isBlockedAddress en producción: también redes privadas, CGNAT, locales únicas y multicast", () => {
  for (const ip of ["10.0.0.5", "192.168.1.1", "172.16.0.1", "172.31.255.1", "100.64.0.1", "fd00::1", "fc00::5", "224.0.0.1", "ff02::1", "::ffff:10.0.0.1"]) {
    assert.equal(isBlockedAddress(ip, true), true, ip);
  }
  for (const ip of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "2001:4860:4860::8888", "148.113.152.93"]) {
    assert.equal(isBlockedAddress(ip, true), false, ip);
  }
});

test("assertHostAllowed: IP, localhost y nombres que resuelven a loopback", async () => {
  for (const host of ["127.0.0.1", "localhost", "db.localhost", "::1", "[::1]", "169.254.169.254", "0.0.0.0", ""]) {
    await assert.rejects(assertHostAllowed(host), BlockedHostError, host);
  }
  await assertHostAllowed("8.8.8.8");
  // Un nombre que no resuelve no es "bloqueado": la conexión fallará sola con ENOTFOUND.
  await assertHostAllowed("no-existe.invalid");
});

test("safeFetch rechaza loopback antes de conectar (IP, nombre y formas cortas)", async () => {
  for (const url of ["http://127.0.0.1:9002/block-logs", "http://localhost:4100/", "http://[::1]/", "http://2130706433/", "http://0/", "http://169.254.169.254/latest/meta-data/"]) {
    await assert.rejects(safeFetch(url, { method: "POST" }), BlockedHostError, url);
  }
});

test("allow.fetch: solo los hosts de la lista (internos incluidos), nunca link-local", async () => {
  process.env.BLOKAY_FETCH_ALLOW = "api.proveedor.com,*.interno.local,10.0.0.9,169.254.169.254";
  try {
    await assert.rejects(safeFetch("https://otro.com/x"), /allow\.fetch/);
    await assert.rejects(safeFetch("http://169.254.169.254/latest/meta-data/"), BlockedHostError);
    assert.equal(hostInList("api.interno.local", ["*.interno.local"]), true);
    assert.equal(hostInList("interno.local", ["*.interno.local"]), false);
    assert.equal(hostInList("API.proveedor.com", ["api.proveedor.com"]), true);
  } finally {
    delete process.env.BLOKAY_FETCH_ALLOW;
  }
});

test("la conexión valida la IP que resuelve en ese momento (DNS rebinding)", async () => {
  const { pinnedLookup } = await import("../../src/runtime/helpers/safe-fetch");
  const err = await new Promise((resolve) => pinnedLookup("localhost", {}, (e: unknown) => resolve(e)));
  assert.ok(err instanceof BlockedHostError);
});
