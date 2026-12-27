/**
 * AES-256-GCM encryption for sensitive tokens (e.g. Home Assistant access tokens).
 * Uses ENCRYPTION_KEY env var (32-byte hex string).
 * Server-side only — never import from client components.
 */

import { createCipheriv, createDecipheriv, randomBytes } from "crypto";

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;

function getKey(): Buffer {
  const hex = process.env.ENCRYPTION_KEY;
  if (!hex || hex.length !== 64) {
    throw new Error(
      "ENCRYPTION_KEY must be a 64-character hex string (32 bytes). Generate with: openssl rand -hex 32"
    );
  }
  return Buffer.from(hex, "hex");
}

/** Encrypt plaintext. Returns base64-encoded `iv:ciphertext:authTag`. */
export function encrypt(plaintext: string): string {
  const key = getKey();
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_LENGTH,
  });

  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  return [
    iv.toString("base64"),
    encrypted.toString("base64"),
    authTag.toString("base64"),
  ].join(":");
}

/** Decrypt a string produced by encrypt(). */
export function decrypt(encoded: string): string {
  const key = getKey();
  const [ivB64, ciphertextB64, authTagB64] = encoded.split(":");

  if (!ivB64 || !ciphertextB64 || !authTagB64) {
    throw new Error("Invalid encrypted format");
  }

  const iv = Buffer.from(ivB64, "base64");
  const ciphertext = Buffer.from(ciphertextB64, "base64");
  const authTag = Buffer.from(authTagB64, "base64");

  const decipher = createDecipheriv(ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_LENGTH,
  });
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]);

  return decrypted.toString("utf8");
}

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Returns true if `value` matches the structural `iv:ciphertext:authTag`
 * base64 format produced by `encrypt()` (12-byte IV, 16-byte GCM auth tag).
 * Used to distinguish wrong-key decryption failures from legacy plaintext so
 * callers never silently double-encrypt or treat ciphertext as a live secret.
 */
export function looksEncrypted(value: string): boolean {
  const parts = value.split(":");
  if (parts.length !== 3) return false;
  const [ivB64, ciphertextB64, authTagB64] = parts;
  if (!ivB64 || !ciphertextB64 || !authTagB64) return false;
  if (!BASE64_RE.test(ivB64) || !BASE64_RE.test(ciphertextB64) || !BASE64_RE.test(authTagB64)) {
    return false;
  }
  return (
    Buffer.from(ivB64, "base64").length === IV_LENGTH &&
    Buffer.from(authTagB64, "base64").length === AUTH_TAG_LENGTH
  );
}
