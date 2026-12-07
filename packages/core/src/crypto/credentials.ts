// Credential encryption for connector auth configs.
//
// WebCrypto only: the Worker runtime has no Node `crypto` module. Stored
// format is versioned so a future algorithm can be introduced without
// ambiguity: `enc:v1:<base64(iv)>:<base64(ciphertext+tag)>`.
//
// Global Constraints: AES-256-GCM, 12-byte random IV. Key material must never
// appear in errors, logs, or API responses.

const CREDENTIAL_PREFIX = "enc:v1:";
const MASKED_VALUE = "••••";

const IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const KEY_BYTES = 32;
const HEX_KEY_PATTERN = /^[0-9a-fA-F]{64}$/;
const BASE64_KEY_LENGTH = 44;
const BASE64_KEY_PATTERN = /^[A-Za-z0-9+/]{43}=$/;

export class CredentialError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CredentialError";
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function decodeKeyMaterial(raw: string): Uint8Array<ArrayBuffer> {
  if (HEX_KEY_PATTERN.test(raw)) {
    const bytes = new Uint8Array(KEY_BYTES);
    for (let i = 0; i < KEY_BYTES; i += 1) {
      bytes[i] = Number.parseInt(raw.slice(i * 2, i * 2 + 2), 16);
    }
    return bytes;
  }

  if (raw.length === BASE64_KEY_LENGTH && BASE64_KEY_PATTERN.test(raw)) {
    const bytes = base64ToBytes(raw);
    if (bytes.length === KEY_BYTES) return bytes;
  }

  // Never echo `raw`: it is (attempted) key material.
  throw new CredentialError(
    "CREDENTIAL_KEY must be 64 hex characters or 44 base64 characters encoding 32 bytes",
  );
}

export async function loadCredentialKey(env: {
  CREDENTIAL_KEY?: string;
}): Promise<CryptoKey | null> {
  const raw = env.CREDENTIAL_KEY;
  if (raw === undefined || raw === "") return null;

  const bytes = decodeKeyMaterial(raw);
  try {
    return await crypto.subtle.importKey(
      "raw",
      bytes,
      { name: "AES-GCM" },
      false,
      ["encrypt", "decrypt"],
    );
  } catch {
    // Import can only fail on unusable material; keep the key out of the
    // message just like the malformed-key path.
    throw new CredentialError("CREDENTIAL_KEY could not be imported");
  }
}

export async function encryptCredential(
  key: CryptoKey,
  plaintext: string,
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      key,
      new TextEncoder().encode(plaintext),
    ),
  );
  return `${CREDENTIAL_PREFIX}${bytesToBase64(iv)}:${bytesToBase64(ciphertext)}`;
}

export async function decryptCredential(
  key: CryptoKey,
  stored: string,
): Promise<string> {
  if (typeof stored !== "string" || !stored.startsWith(CREDENTIAL_PREFIX)) {
    throw new CredentialError("invalid encrypted credential");
  }

  const parts = stored.slice(CREDENTIAL_PREFIX.length).split(":");
  if (parts.length !== 2) {
    throw new CredentialError("invalid encrypted credential");
  }

  const [ivPart, ciphertextPart] = parts;
  let iv: Uint8Array<ArrayBuffer>;
  let ciphertext: Uint8Array<ArrayBuffer>;
  try {
    iv = base64ToBytes(ivPart);
    ciphertext = base64ToBytes(ciphertextPart);
  } catch {
    throw new CredentialError("invalid encrypted credential");
  }

  if (iv.length !== IV_BYTES || ciphertext.length < GCM_TAG_BYTES) {
    throw new CredentialError("invalid encrypted credential");
  }

  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv },
      key,
      ciphertext,
    );
    return new TextDecoder().decode(plaintext);
  } catch {
    // Wrong key or tampered ciphertext: fail closed, do not leak details.
    throw new CredentialError("credential decryption failed");
  }
}

export function maskAuthConfig(auth: {
  type: string;
  name: string;
  value: string;
}): { type: string; name: string; value: string } {
  return { type: auth.type, name: auth.name, value: MASKED_VALUE };
}
