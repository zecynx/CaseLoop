import {
  argon2id,
  argon2Verify,
  setWASMModules,
} from "argon2-wasm-edge";
// @ts-expect-error -- Wrangler bundles `.wasm` imports as WebAssembly.Module.
import argon2WASM from "argon2-wasm-edge/wasm/argon2.wasm";
// @ts-expect-error -- Wrangler bundles `.wasm` imports as WebAssembly.Module.
import blake2bWASM from "argon2-wasm-edge/wasm/blake2b.wasm";

export const API_TOKEN_PREFIX = "sb_";

// Global Constraints: timeCost=3, memorySize=65536, parallelism=1, hashLength=32.
// argon2-wasm-edge names the time cost `iterations`.
const ARGON2_OPTIONS = {
  iterations: 3,
  memorySize: 65536,
  parallelism: 1,
  hashLength: 32,
  outputType: "encoded" as const,
};

// Workers cannot compile the bundled base64 WASM at runtime, so the modules
// must be injected explicitly. Cache the promise so injection runs once.
let wasmReady: Promise<void> | null = null;

function ensureWASM(): Promise<void> {
  if (wasmReady === null) {
    wasmReady = setWASMModules({ argon2WASM, blake2bWASM });
  }
  return wasmReady;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

export async function hashPassword(password: string): Promise<string> {
  await ensureWASM();
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return argon2id({ ...ARGON2_OPTIONS, password, salt });
}

export async function verifyPassword(
  hash: string,
  password: string,
): Promise<boolean> {
  try {
    await ensureWASM();
    return await argon2Verify({ hash, password });
  } catch {
    // Fail closed: a malformed/corrupt stored hash must deny, not reject.
    return false;
  }
}

export function generateToken(): string {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
}

export async function hashApiToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token),
  );
  return bytesToHex(new Uint8Array(digest));
}
