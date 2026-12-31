import crypto from 'crypto';
import type { CredentialMap } from '../runner/secrets';

/**
 * A key sealed for the cloud (P-UA-41, contract v1 "Sealed key"): encrypted on this Mac with a fresh
 * AES-256-GCM key, which is wrapped with the cloud's public RSA key, so only the retrieval server's
 * KMS key opens it. The proxy only checks its shape; it never sees the key.
 */
export const SEALED_VERSION = 1;
export const SEALING_ALGORITHM = 'RSAES_OAEP_SHA_256';
const AAD_PREFIX = 'gfy-tool-credential:v1';
const VENDOR_KEY_AAD_PREFIX = 'gfy-vendor-key:v1';
const VECTOR_DB_AAD_PREFIX = 'gfy-vectordb:v1';
const IV_BYTES = 12;
const KEY_BYTES = 32;

/** GET /tool-credentials/sealing-key's answer: the cloud's public key, base64 SPKI DER. */
export interface SealingKey {
  keyId: string;
  algorithm: string;
  publicKey: string;
  /** The cloud compares a key's `knownSavedAt` with the one it has; an earlier one refuses a save that names it. */
  takesKnownSavedAt?: boolean;
  /** The cloud takes the addresses a connector's key is for (cloudAddresses.ts); one that doesn't say so refuses them. */
  takesAddresses?: boolean;
}

/** The `sealed` field of POST /tool-credentials: every part standard base64. */
export interface Sealed {
  v: typeof SEALED_VERSION;
  keyId: string;
  wrappedKey: string;
  iv: string;
  ciphertext: string;
}

export function isSealingKey(value: unknown): value is SealingKey {
  const key = value as SealingKey | null;
  return !!key && typeof key.keyId === 'string' && !!key.keyId && key.algorithm === SEALING_ALGORITHM && typeof key.publicKey === 'string' && !!key.publicKey;
}

/** The additional data a sealed key is bound to: the account and the tool, so a copied blob opens nowhere else. */
export function sealingAad(customerId: string, toolType: string): Buffer {
  return Buffer.from(`${AAD_PREFIX}\n${customerId}\n${toolType}`, 'utf8');
}

/** An LLM or embedding key's row in the cloud: the account and the vendor as the cloud stores it (OPENAI, CLAUDE, VOYAGE, ...). */
export function vendorKeyAad(customerId: string, vendor: string): Buffer {
  return Buffer.from(`${VENDOR_KEY_AAD_PREFIX}\n${customerId}\n${vendor}`, 'utf8');
}

/** The account's vector database connection, sealed as one `{endpoint, token}` document. */
export function vectorDbAad(customerId: string, vendor: string): Buffer {
  return Buffer.from(`${VECTOR_DB_AAD_PREFIX}\n${customerId}\n${vendor}`, 'utf8');
}

/** AES-256-GCM over the plaintext, the 16-byte tag at the end. */
export function encryptSealed(plaintext: string, aesKey: Buffer, iv: Buffer, aad: Buffer): Buffer {
  const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
  cipher.setAAD(aad);
  return Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final(), cipher.getAuthTag()]);
}

/** Seals a credential map for the account's tool with the cloud's public key. */
export function seal(credentials: CredentialMap, key: SealingKey, customerId: string, toolType: string, random: (size: number) => Buffer = crypto.randomBytes): Sealed {
  return sealText(JSON.stringify(credentials), key, sealingAad(customerId, toolType), random);
}

/** Seals one text (a key, or a JSON document) under `aad` with the cloud's public key. */
export function sealText(text: string, key: SealingKey, aad: Buffer, random: (size: number) => Buffer = crypto.randomBytes): Sealed {
  const aesKey = random(KEY_BYTES);
  const iv = random(IV_BYTES);
  const ciphertext = encryptSealed(text, aesKey, iv, aad);
  const publicKey = crypto.createPublicKey({ key: Buffer.from(key.publicKey, 'base64'), format: 'der', type: 'spki' });
  const wrappedKey = crypto.publicEncrypt({ key: publicKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, aesKey);
  return { v: SEALED_VERSION, keyId: key.keyId, wrappedKey: wrappedKey.toString('base64'), iv: iv.toString('base64'), ciphertext: ciphertext.toString('base64') };
}
