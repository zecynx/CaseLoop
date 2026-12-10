import type { PasswordHasher } from "../runtime/services";

export const DEMO_PBKDF2_ITERATIONS = 1000;

const PBKDF2_PREFIX = "pbkdf2-sha256";
const SALT_BYTES = 16;
const KEY_BITS = 256;
/** Bound verification work so a corrupt row cannot burn the request budget. */
const MAX_DEMO_PBKDF2_ITERATIONS = 10_000;

export interface DemoPasswordHasherOptions {
  /** Verifies hashes produced before the demo hasher existed (argon2id). */
  legacyVerify?: (hash: string, password: string) => Promise<boolean>;
}

function encodeHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function decodeHex(value: string): Uint8Array<ArrayBuffer> | undefined {
  if (value.length === 0 || value.length % 2 !== 0) return undefined;
  if (!/^[0-9a-f]+$/.test(value)) return undefined;

  const bytes = new Uint8Array(value.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

async function derive(
  password: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
  bits: number,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const derived = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    key,
    bits,
  );
  return new Uint8Array(derived);
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/**
 * Deliberately weak password hasher for the public, shared demo accounts.
 * PBKDF2-SHA256 with 1,000 iterations keeps each login around 1ms of CPU so
 * the demo stays inside the Workers Free budget. Never use it for real users.
 */
export function createDemoPasswordHasher(
  options: DemoPasswordHasherOptions = {},
): PasswordHasher {
  return {
    async hash(password) {
      const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
      const derived = await derive(
        password,
        salt,
        DEMO_PBKDF2_ITERATIONS,
        KEY_BITS,
      );
      return `${PBKDF2_PREFIX}$${DEMO_PBKDF2_ITERATIONS}$${encodeHex(salt)}$${encodeHex(derived)}`;
    },

    async verify(hash, password) {
      if (!hash.startsWith(`${PBKDF2_PREFIX}$`)) {
        if (hash.startsWith("$argon2") && options.legacyVerify) {
          try {
            return await options.legacyVerify(hash, password);
          } catch {
            return false;
          }
        }
        return false;
      }

      const parts = hash.split("$");
      if (parts.length !== 4) return false;

      const [, iterationsPart, saltPart, hashPart] = parts;
      if (!/^[1-9][0-9]*$/.test(iterationsPart)) return false;

      const iterations = Number(iterationsPart);
      if (iterations > MAX_DEMO_PBKDF2_ITERATIONS) return false;

      const salt = decodeHex(saltPart);
      const expected = decodeHex(hashPart);
      if (
        salt === undefined ||
        salt.length !== SALT_BYTES ||
        expected === undefined ||
        expected.length !== KEY_BITS / 8
      ) {
        return false;
      }

      try {
        const actual = await derive(password, salt, iterations, KEY_BITS);
        return constantTimeEqual(actual, expected);
      } catch {
        return false;
      }
    },
  };
}

/** Selects the weak demo hasher only when demo mode is on. */
export function selectPasswordHasher(
  demoMode: boolean,
  strong: PasswordHasher,
): PasswordHasher {
  if (!demoMode) return strong;
  return createDemoPasswordHasher({
    legacyVerify: (hash, password) => strong.verify(hash, password),
  });
}
