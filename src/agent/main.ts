#!/usr/bin/env node
import fs from "fs";
import os from "os";
import path from "path";
import { BlokayClient, ServerError } from "./client";
import { ConfigError, DEFAULT_SERVER, loadEnvFile, readConfig, type AgentConfig } from "./config";
import { generateKeys, readIdentity, Signer, writeIdentity } from "./identity";
import { JobRunner } from "./jobs";
import { errorMessage, log, openLogFile } from "./log";
import { AgentLoop, EXIT_REVOKED, FatalError } from "./loop";
import { LocalStore } from "./store";

/**
 * blokay-agent: corre en un servidor Linux del cliente, atiende los datasources de su agent.yaml y habla con Blokay
 * solo hacia afuera (HTTPS). Comandos: run · register · status · check-config · pending · approve · version.
 */

const VERSION: string = process.env.BLOKAY_AGENT_VERSION || require("../../package.json").version;

const paths = () => {
  const data = process.env.BLOKAY_AGENT_DATA || "/var/lib/blokay-agent";
  return {
    config: process.env.BLOKAY_AGENT_CONFIG || "/etc/blokay-agent/agent.yaml",
    env: process.env.BLOKAY_AGENT_ENV || "/etc/blokay-agent/agent.env",
    data,
    identity: path.join(data, "identity.json"),
    store: path.join(data, "store"),
    tmp: path.join(data, "tmp"),
  };
};

const USAGE = `blokay-agent ${VERSION}

Usage:
  blokay-agent run                         Connect to Blokay and serve jobs (what the systemd service runs)
  blokay-agent register --token <bkit_…>   Register this machine (once). Options: --url <server> --name <name> --force
  blokay-agent status                      Identity, connections and whether Blokay is reachable
  blokay-agent check-config                Validate agent.yaml and the password variables
  blokay-agent pending                     Versions waiting for local approval
  blokay-agent approve <hash…> | --all     Approve versions (approve_new_versions: true)
  blokay-agent version

Environment: BLOKAY_AGENT_CONFIG (${"/etc/blokay-agent/agent.yaml"}), BLOKAY_AGENT_ENV, BLOKAY_AGENT_DATA, BLOKAY_DS_<ID>_PASSWORD
`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  if (i >= 0) return args[i + 1];
  const eq = args.find((a) => a.startsWith(`--${name}=`));
  return eq?.slice(name.length + 3);
}

function loadConfig(reload = false): AgentConfig {
  const p = paths();
  loadEnvFile(p.env, process.env, reload);
  return readConfig(p.config);
}

function prepareRuntimeEnv(config: AgentConfig) {
  const p = paths();
  fs.mkdirSync(p.tmp, { recursive: true, mode: 0o750 });
  process.env.NODE_ENV = "production";
  process.env.EXECUTOR_TMP_DIR = p.tmp;
  if (config.fetch === null) delete process.env.BLOKAY_FETCH_ALLOW;
  else process.env.BLOKAY_FETCH_ALLOW = config.fetch.join(",");
  // Las contraseñas no pasan a los procesos que corren el código de los bloques (ver runtime/helpers/sandbox.ts).
}

async function run() {
  process.title = "blokay-agent";
  const p = paths();
  let config = loadConfig();
  openLogFile(config.logFile);
  for (const w of config.warnings) log.warn({}, w);
  const identity = readIdentity(p.identity);
  if (!identity) {
    log.error({ identity: p.identity }, "this agent is not registered; run: blokay-agent register --token <token>");
    process.exit(EXIT_REVOKED);
  }
  prepareRuntimeEnv(config);
  const { poolRuntime, stopRuntime, recycleRuntime } = await import("./runtime");
  const signer = new Signer(identity);
  const store = new LocalStore(p.store);
  const runner = new JobRunner(config, poolRuntime, store);
  const client = new BlokayClient(identity.server, VERSION, signer, identity.agentId);
  const loop = new AgentLoop({
    client,
    signer,
    runner,
    store,
    config: () => config,
    version: VERSION,
    pinnedSigningKey: identity.signingPublicKey,
  });

  // `systemctl reload blokay-agent` (SIGHUP): relee agent.yaml sin cortar lo que está corriendo.
  process.on("SIGHUP", () => {
    try {
      const next = loadConfig(true);
      config = next;
      runner.setConfig(next);
      prepareRuntimeEnv(next);
      // El proceso que corre el código lleva el `allow.fetch` y las conexiones viejas: se recicla al quedar libre.
      recycleRuntime();
      openLogFile(next.logFile);
      for (const w of next.warnings) log.warn({}, w);
      loop.refresh();
      log.info({ connections: next.connections.map((c) => c.datasource) }, "agent.yaml reloaded");
    } catch (err) {
      log.error({ error: errorMessage(err) }, "agent.yaml has errors; keeping the previous configuration");
    }
  });
  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info({ signal }, "stopping");
    loop.stop();
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  log.info(
    { version: VERSION, agentId: identity.agentId, server: identity.server, connections: config.connections.map((c) => c.datasource) },
    "blokay-agent starting",
  );
  try {
    await loop.run();
    stopRuntime();
    process.exit(0);
  } catch (err) {
    stopRuntime();
    if (err instanceof FatalError) {
      log.error({}, err.message);
      process.exit(EXIT_REVOKED);
    }
    throw err;
  }
}

async function register(args: string[]) {
  const p = paths();
  const token = flag(args, "token") || process.env.BLOKAY_INSTALL_TOKEN;
  if (!token) throw new Error("--token is required (copy it from Blokay: Datasource → My own infrastructure)");
  if (fs.existsSync(p.identity) && !args.includes("--force")) {
    console.log(`Already registered (${p.identity}). Use --force to register again as a new agent.`);
    return;
  }
  let configServer: string | undefined;
  let name: string | undefined = flag(args, "name");
  try {
    const config = loadConfig();
    configServer = config.server;
    name ??= config.name ?? undefined;
  } catch {
    // agent.yaml todavía no existe: el instalador lo escribe después.
  }
  const server = (flag(args, "url") || configServer || DEFAULT_SERVER).replace(/\/+$/, "");
  if (!/^https:\/\//.test(server) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(server)) {
    throw new Error("--url must be https://");
  }
  const keys = generateKeys();
  const client = new BlokayClient(server, VERSION, null, null);
  const res = await client.post<{ agentId: string; workspaceId: number; datasourceId: number | null; signingPublicKey: string }>(
    "/v1/agent/register",
    { token, publicKey: keys.publicKey, name: name ?? os.hostname(), hostname: os.hostname(), version: VERSION, platform: `${process.platform}-${process.arch}` },
    { signed: false, timeoutMs: 30_000 },
  );
  writeIdentity(p.identity, {
    agentId: res.agentId,
    server,
    workspaceId: res.workspaceId ?? null,
    privateKey: keys.privateKey,
    publicKey: keys.publicKey,
    signingPublicKey: res.signingPublicKey,
    registeredAt: new Date().toISOString(),
  });
  console.log(`Registered agent ${res.agentId} in workspace ${res.workspaceId}.`);
  if (res.datasourceId) console.log(`Add datasource ${res.datasourceId} to ${p.config} (connections) and start the service.`);
}

async function status() {
  const p = paths();
  const identity = readIdentity(p.identity);
  console.log(`blokay-agent ${VERSION}`);
  console.log(`config:   ${p.config}`);
  console.log(`identity: ${identity ? `${identity.agentId} → ${identity.server}` : "not registered"}`);
  let config: AgentConfig | null = null;
  try {
    config = loadConfig();
    for (const c of config.connections) {
      const r = c.rules;
      console.log(
        `  datasource ${c.datasource}: ${c.engine}://${c.database.username}@${c.database.host}:${c.database.port}/${c.database.database}` +
          `${c.sandbox ? " (+sandbox)" : ""} · operations: ${r.operations.join(",") || "none"} · direct_sql: ${r.directSql}`,
      );
    }
    for (const w of config.warnings) console.log(`  ! ${w}`);
  } catch (err) {
    console.log(`  ! ${errorMessage(err)}`);
  }
  if (!identity) return void (process.exitCode = 1);
  const client = new BlokayClient(identity.server, VERSION, new Signer(identity), identity.agentId);
  try {
    // El mismo saludo del servicio (idempotente): comprueba red, firma, que el agente no esté revocado y sus conexiones.
    await client.post("/v1/agent/hello", helloOf(config), { timeoutMs: 20_000 });
    console.log("blokay:   reachable, agent accepted");
  } catch (err) {
    console.log(`blokay:   ${err instanceof ServerError && err.status === 403 ? "agent REVOKED" : errorMessage(err)}`);
    process.exitCode = 1;
  }
  const store = new LocalStore(p.store);
  const counts = store.counts();
  console.log(`local copy: ${counts.blocks} blocks, ${counts.monitors} monitors, ${counts.pending} pending approval`);
}

function helloOf(config: AgentConfig | null) {
  const p = paths();
  return {
    version: VERSION,
    hostname: os.hostname(),
    platform: `${process.platform}-${process.arch}`,
    protocol: 1,
    datasources: (config?.connections ?? []).map((c) => ({ id: c.datasource, engine: c.engine, sandbox: Boolean(c.sandbox) })),
    inventory: {
      ...new LocalStore(p.store).counts(),
      approveNewVersions: config?.approveNewVersions ?? false,
      directSql: (config?.connections ?? []).some((c) => c.rules.directSql),
    },
  };
}

function checkConfig() {
  const config = loadConfig();
  console.log(`OK: ${config.connections.length} connection(s)`);
  for (const w of config.warnings) console.log(`! ${w}`);
  if (config.warnings.length) process.exitCode = 1;
}

function pending() {
  const list = new LocalStore(paths().store).pending();
  if (!list.length) return console.log("Nothing pending.");
  // Nombre e id vienen de Blokay: sin caracteres de control (una secuencia ANSI podría esconder una entrada).
  const clean = (s: unknown) => String(s).replace(/[\u0000-\u001f\u007f-\u009f]/g, "?");
  for (const p of list) console.log(`${p.hash}  ${clean(p.kind).padEnd(7)}  ${clean(p.id)}  ${clean(p.name)}  (${clean(p.receivedAt)})`);
  console.log(`\nReview the code in ${paths().store}/<blocks|monitors>/<id>/<hash>.json, then: blokay-agent approve <hash>`);
}

function approve(args: string[]) {
  const store = new LocalStore(paths().store);
  const hashes = args.filter((a) => !a.startsWith("--"));
  let approved;
  try {
    approved = store.approve(args.includes("--all") ? "all" : hashes);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
    return;
  }
  if (!approved.length) {
    console.log("No pending version matches (use the full hash, or at least 12 characters of it).");
    process.exitCode = 1;
    return;
  }
  for (const p of approved) console.log(`approved ${p.hash} ${p.kind} ${String(p.name).replace(/[\u0000-\u001f\u007f-\u009f]/g, "?")}`);
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case "run":
      return run();
    case "register":
      return register(args);
    case "status":
      return status();
    case "check-config":
      return checkConfig();
    case "pending":
      return pending();
    case "approve":
      return approve(args);
    case "version":
    case "--version":
      return console.log(VERSION);
    default:
      console.log(USAGE);
      if (command && command !== "help" && command !== "--help") process.exitCode = 2;
  }
}

main().catch((err) => {
  const message = err instanceof ConfigError || err instanceof ServerError ? err.message : errorMessage(err);
  console.error(`blokay-agent: ${message}`);
  process.exit(1);
});
