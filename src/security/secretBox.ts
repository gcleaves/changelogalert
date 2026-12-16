import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/**
 * Encrypts secrets the server stores for tenants (OIDC client secrets) with
 * AES-256-GCM under ENCRYPTION_KEY. A database backup alone doesn't reveal them.
 *
 * Stored form: "v1.<key id>.<iv>.<ciphertext + tag>" (base64url parts). The key
 * id lets an older key (ENCRYPTION_KEY_PREVIOUS) still decrypt after rotation.
 * Each value is bound to where it's stored (`context`, e.g. "tenant:3:oidc"),
 * so a ciphertext copied into another tenant's row doesn't decrypt there.
 */
export interface SecretBox {
  encrypt(plain: string, context: string): string;
  /** Throws SecretBoxError if the value can't be decrypted with any known key. */
  decrypt(boxed: string, context: string): string;
  /** Whether a value was encrypted with an older key and should be re-encrypted. */
  isStale(boxed: string): boolean;
}

export class SecretBoxError extends Error {}

export const KEY_BYTES = 32;

export function keyId(key: Buffer): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 8);
}

/** Parses ENCRYPTION_KEY: 32 random bytes, base64. */
export function parseKey(value: string, name = "ENCRYPTION_KEY"): Buffer {
  const key = Buffer.from(value.trim(), "base64");
  if (key.length !== KEY_BYTES || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(value.trim())) {
    throw new Error(`${name} must be ${KEY_BYTES} random bytes, base64-encoded (e.g. from: openssl rand -base64 32).`);
  }
  return key;
}

export function createSecretBox(current: Buffer, previous: Buffer[] = []): SecretBox {
  const currentId = keyId(current);
  const keys = new Map<string, Buffer>([[currentId, current], ...previous.map((k) => [keyId(k), k] as [string, Buffer])]);

  return {
    encrypt(plain, context) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", current, iv);
      cipher.setAAD(Buffer.from(context, "utf8"));
      const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final(), cipher.getAuthTag()]);
      return ["v1", currentId, iv.toString("base64url"), body.toString("base64url")].join(".");
    },
    decrypt(boxed, context) {
      const [v, kid, ivPart, bodyPart] = boxed.split(".");
      const key = kid ? keys.get(kid) : undefined;
      if (v !== "v1" || !ivPart || !bodyPart) throw new SecretBoxError("Not an encrypted value.");
      if (!key) throw new SecretBoxError(`Encrypted with a key this server doesn't have (key id ${kid}). Set ENCRYPTION_KEY or ENCRYPTION_KEY_PREVIOUS to it.`);
      const body = Buffer.from(bodyPart, "base64url");
      if (body.length < 16) throw new SecretBoxError("Encrypted value is truncated.");
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivPart, "base64url"));
        decipher.setAAD(Buffer.from(context, "utf8"));
        decipher.setAuthTag(body.subarray(body.length - 16));
        return Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()]).toString("utf8");
      } catch {
        throw new SecretBoxError("Encrypted value doesn't match its key or place.");
      }
    },
    isStale(boxed) {
      return boxed.split(".")[1] !== currentId;
    },
  };
}
