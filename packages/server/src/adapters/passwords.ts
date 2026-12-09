import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as argon2WasmEdge from "argon2-wasm-edge";
import type { PasswordHasher } from "@caseloop/core/runtime/services";

const require = createRequire(import.meta.url);

// Global Constraints: timeCost=3, memoryCost=65536, parallelism=1, hashLength=32.
export const ARGON2_PARAMS = {
  timeCost: 3,
  memoryCost: 65536,
  parallelism: 1,
  hashLength: 32,
  saltLength: 16,
} as const;

// Node has no bundler-provided `.wasm` modules, so read and compile the
// package's WASM files directly. Cache the promise so init runs once.
let ready: Promise<void> | undefined;

function init(): Promise<void> {
  ready ??= (async () => {
    const [argon2WASM, blake2bWASM] = await Promise.all([
      WebAssembly.compile(
        readFileSync(require.resolve("argon2-wasm-edge/wasm/argon2.wasm")),
      ),
      WebAssembly.compile(
        readFileSync(require.resolve("argon2-wasm-edge/wasm/blake2b.wasm")),
      ),
    ]);
    await argon2WasmEdge.setWASMModules({ argon2WASM, blake2bWASM });
  })();
  return ready;
}

export function createPasswordHasher(): PasswordHasher {
  return {
    async hash(password) {
      await init();
      const salt = crypto.getRandomValues(
        new Uint8Array(ARGON2_PARAMS.saltLength),
      );
      return argon2WasmEdge.argon2id({
        password,
        salt,
        iterations: ARGON2_PARAMS.timeCost,
        memorySize: ARGON2_PARAMS.memoryCost,
        parallelism: ARGON2_PARAMS.parallelism,
        hashLength: ARGON2_PARAMS.hashLength,
        outputType: "encoded",
      });
    },

    async verify(hash, password) {
      try {
        await init();
        return await argon2WasmEdge.argon2Verify({ hash, password });
      } catch {
        // Fail closed: a malformed/corrupt stored hash must deny, not reject.
        return false;
      }
    },
  };
}
