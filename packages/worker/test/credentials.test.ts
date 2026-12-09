/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { describe, expect, it } from "vitest";
import {
  CredentialError,
  decryptCredential,
  encryptCredential,
  loadCredentialKey,
  maskAuthConfig,
} from "@caseloop/core/crypto/credentials";

// Test-only dummy key material (32 bytes). Never assert on real secrets.
const HEX_KEY =
  "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
const BASE64_KEY = "ABEiM0RVZneImaq7zN3u/wARIjNEVWZ3iJmqu8zd7v8=";

describe("credentials", () => {
  it("encrypt/decrypt roundtrip", async () => {
    const key = await loadCredentialKey({ CREDENTIAL_KEY: HEX_KEY });
    expect(key).not.toBeNull();

    const stored = await encryptCredential(key!, "secret-value");
    expect(stored.startsWith("enc:v1:")).toBe(true);
    expect(stored).not.toContain("secret-value");
    await expect(decryptCredential(key!, stored)).resolves.toBe("secret-value");
  });

  it("loadCredentialKey accepts a 44-character base64 key", async () => {
    const key = await loadCredentialKey({ CREDENTIAL_KEY: BASE64_KEY });
    expect(key).not.toBeNull();

    const stored = await encryptCredential(key!, "base64-key-secret");
    await expect(decryptCredential(key!, stored)).resolves.toBe(
      "base64-key-secret",
    );
  });

  it("decrypt malformed stored value → CredentialError", async () => {
    const key = await loadCredentialKey({ CREDENTIAL_KEY: HEX_KEY });
    const malformed = [
      "",
      "not-encrypted",
      "enc:v1:only-one-part",
      "enc:v1:AAAA:BBBB",
      "enc:v2:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAA==",
    ];

    for (const stored of malformed) {
      await expect(decryptCredential(key!, stored)).rejects.toBeInstanceOf(
        CredentialError,
      );
    }
  });

  it("loadCredentialKey: unset → null; malformed → throws without echoing key", async () => {
    await expect(loadCredentialKey({})).resolves.toBeNull();
    await expect(
      loadCredentialKey({ CREDENTIAL_KEY: "" }),
    ).resolves.toBeNull();

    const malformed = "not-a-valid-credential-key";
    let caught: unknown;
    try {
      await loadCredentialKey({ CREDENTIAL_KEY: malformed });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(CredentialError);
    expect((caught as Error).message).not.toContain(malformed);
  });

  it("maskAuthConfig always returns bullet value", () => {
    expect(
      maskAuthConfig({
        type: "header",
        name: "Authorization",
        value: "Bearer super-secret",
      }),
    ).toEqual({
      type: "header",
      name: "Authorization",
      value: "••••",
    });
  });
});
