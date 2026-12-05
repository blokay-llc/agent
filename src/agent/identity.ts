import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "crypto";
import fs from "fs";
import path from "path";

/**
 * Identidad del agente: su llave Ed25519 (la privada nunca sale de esta máquina), su id en Blokay, el servidor y la
 * llave pública de Blokay fijada al registrarse. Archivo 0600 del usuario `blokay-agent`.
 */
export type Identity = {
  agentId: string;
  server: string;
  workspaceId: number | null;
  /** PKCS8 PEM. */
  privateKey: string;
  /** SPKI DER base64 (lo que conoce Blokay). */
  publicKey: string;
  /** Llave de Blokay (SPKI DER base64): firma cada trabajo. */
  signingPublicKey: string;
  registeredAt: string;
};

export const generateKeys = () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    privateKey: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
};

export function readIdentity(file: string): Identity | null {
  if (!fs.existsSync(file)) return null;
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!data?.agentId || !data?.privateKey || !data?.signingPublicKey || !data?.server) {
    throw new Error(`${file} is incomplete; run blokay-agent register again`);
  }
  return data as Identity;
}

export function writeIdentity(file: string, identity: Identity) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(identity, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export const sha256Hex = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

/** Texto que firma el agente en cada request (igual que en Blokay). */
export const requestSigningInput = (method: string, urlPath: string, timestamp: string, bodySha256: string) =>
  `${method.toUpperCase()}\n${urlPath}\n${timestamp}\n${bodySha256}`;

/**
 * Texto que firma Blokay en cada trabajo: para qué agente es y cuándo se emitió, así un trabajo copiado no sirve en
 * otro agente ni más tarde (ver `JOB_MAX_AGE_MS` en loop.ts).
 */
export const jobSigningInput = (agentId: string, jobId: string, op: string, issuedAt: number, payload: string) =>
  `blokay-job-v2\n${agentId}\n${jobId}\n${op}\n${issuedAt}\n${payload}`;

export class Signer {
  private key: KeyObject;
  private blokay: KeyObject;

  private agentId: string;

  constructor(identity: Pick<Identity, "privateKey" | "signingPublicKey" | "agentId">) {
    this.agentId = identity.agentId;
    this.key = createPrivateKey(identity.privateKey);
    this.blokay = createPublicKey({ key: Buffer.from(identity.signingPublicKey, "base64"), format: "der", type: "spki" });
  }

  sign(text: string): string {
    return sign(null, Buffer.from(text), this.key).toString("base64");
  }

  /** ¿El trabajo lo firmó Blokay? Nunca lanza. */
  verifyJob(job: { id: string; op: string; issuedAt: number; payload: string; signature: string }): boolean {
    try {
      if (typeof job.id !== "string" || typeof job.op !== "string" || typeof job.payload !== "string" || !Number.isSafeInteger(job.issuedAt)) return false;
      const text = jobSigningInput(this.agentId, job.id, job.op, job.issuedAt, job.payload);
      return verify(null, Buffer.from(text), this.blokay, Buffer.from(String(job.signature), "base64"));
    } catch {
      return false;
    }
  }
}
