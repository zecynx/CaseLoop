import Database from "better-sqlite3";
import { beforeEach, describe, expect, it } from "vitest";
import { createSessionStore, ensureSessionSchema } from "../src/adapters/sessions";

let raw: Database.Database;
let now: number;

beforeEach(() => {
  raw = new Database(":memory:");
  ensureSessionSchema(raw);
  now = 1_000_000;
});

describe("sqlite session store", () => {
  it("round-trips values and overwrites on put", async () => {
    const store = createSessionStore(raw, { now: () => now });
    await store.put("sess:a", "one", { expirationTtl: 60 });
    expect(await store.get("sess:a")).toBe("one");
    await store.put("sess:a", "two", { expirationTtl: 60 });
    expect(await store.get("sess:a")).toBe("two");
  });

  it("treats an expired value as missing and deletes it", async () => {
    const store = createSessionStore(raw, { now: () => now });
    await store.put("sess:b", "v", { expirationTtl: 60 });
    now += 61_000;
    expect(await store.get("sess:b")).toBeNull();
    expect(raw.prepare("select count(*) as n from sessions").get()).toEqual({ n: 0 });
  });

  it("defaults missing expirationTtl to seven days", async () => {
    const store = createSessionStore(raw, { now: () => now });
    await store.put("sess:d", "v");
    now += 6 * 24 * 60 * 60 * 1000;
    expect(await store.get("sess:d")).toBe("v");
    now += 2 * 24 * 60 * 60 * 1000;
    expect(await store.get("sess:d")).toBeNull();
  });

  it("deletes values", async () => {
    const store = createSessionStore(raw, { now: () => now });
    await store.put("sess:c", "v", { expirationTtl: 60 });
    await store.delete("sess:c");
    expect(await store.get("sess:c")).toBeNull();
  });

  it("ensureSessionSchema is idempotent", () => {
    expect(() => ensureSessionSchema(raw)).not.toThrow();
    expect(() => ensureSessionSchema(raw)).not.toThrow();
    expect(raw.prepare("select count(*) as n from sessions").get()).toEqual({ n: 0 });
  });
});
