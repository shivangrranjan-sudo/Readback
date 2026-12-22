// AES-256-GCM envelope: v1:<keyId>:<iv>:<tag>:<ciphertext>, base64url parts.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export interface KeyRing {
  activeKeyId: string;
  keys: ReadonlyMap<string, Buffer>;
}

export class SecretsError extends Error {}

// first entry is the active key
export function parseKeyRing(spec: string): KeyRing {
  const keys = new Map<string, Buffer>();
  let activeKeyId: string | null = null;
  for (const entry of spec.split(",").map((s) => s.trim()).filter(Boolean)) {
    const idx = entry.indexOf(":");
    if (idx <= 0) throw new SecretsError("Encryption keys must be formatted as <id>:<base64 key>");
    const id = entry.slice(0, idx);
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) throw new SecretsError(`Invalid key id "${id}"`);
    const key = Buffer.from(entry.slice(idx + 1), "base64");
    if (key.length !== 32) throw new SecretsError(`Key "${id}" must be 32 bytes (base64-encoded); got ${key.length}`);
    if (keys.has(id)) throw new SecretsError(`Duplicate key id "${id}"`);
    keys.set(id, key);
    activeKeyId ??= id;
  }
  if (!activeKeyId) throw new SecretsError("At least one encryption key is required");
  return { activeKeyId, keys };
}

export function generateKey(): string {
  return randomBytes(32).toString("base64");
}

export function encryptSecret(ring: KeyRing, plaintext: string, purpose: string): string {
  const key = ring.keys.get(ring.activeKeyId)!;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(purpose, "utf8"));
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ["v1", ring.activeKeyId, iv.toString("base64url"), tag.toString("base64url"), ct.toString("base64url")].join(":");
}

export function decryptSecret(ring: KeyRing, envelope: string, purpose: string): string {
  try {
    return decryptWithPurpose(ring, envelope, purpose);
  } catch (err) {
    // secrets stored before the rename were bound to the old purpose prefix
    if (!(err instanceof SecretsError) || !purpose.startsWith("readback:")) throw err;
    return decryptWithPurpose(ring, envelope, "contractpulse:" + purpose.slice("readback:".length));
  }
}

function decryptWithPurpose(ring: KeyRing, envelope: string, purpose: string): string {
  const parts = envelope.split(":");
  if (parts.length !== 5 || parts[0] !== "v1") throw new SecretsError("Unrecognised secret envelope");
  const [, keyId, ivB64, tagB64, ctB64] = parts as [string, string, string, string, string];
  const key = ring.keys.get(keyId);
  if (!key) throw new SecretsError(`Secret was encrypted with unknown key "${keyId}"`);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64url"));
    decipher.setAAD(Buffer.from(purpose, "utf8"));
    decipher.setAuthTag(Buffer.from(tagB64, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(ctB64, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    // Never include ciphertext or key material in the error.
    throw new SecretsError("Secret could not be decrypted (wrong key or tampered data)");
  }
}

export function envelopeKeyId(envelope: string): string | null {
  const parts = envelope.split(":");
  return parts.length === 5 && parts[0] === "v1" ? parts[1]! : null;
}
