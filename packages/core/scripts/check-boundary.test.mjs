import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./check-boundary.mjs", import.meta.url));

function runWithSource(source) {
  const root = mkdtempSync(join(tmpdir(), "cl-boundary-"));
  mkdirSync(join(root, "src", "db"), { recursive: true });
  writeFileSync(join(root, "src", "db", "schema.ts"), "// schema\n");
  writeFileSync(join(root, "src", "bad.ts"), source);
  return spawnSync(process.execPath, [script, root], { encoding: "utf8" });
}

test("fails on @cloudflare import and c.env", () => {
  const result = runWithSource('import "@cloudflare/workers-types";\nconst x = c.env.DB;\n');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /@cloudflare\//);
  assert.match(result.stderr, /c\.env\./);
});

test("fails on drizzle-orm/d1, db.batch and .run(sql", () => {
  const result = runWithSource(
    'import "drizzle-orm/d1";\ndb.batch([]);\ndb.run(sql`select 1`);\n',
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /drizzle-orm\/d1/);
  assert.match(result.stderr, /db\.batch\(/);
  assert.match(result.stderr, /\.run\(sql/);
});

test("allows unixepoch only in src/db/schema.ts", () => {
  assert.equal(runWithSource("const x = 1;\n").status, 0);
  const result = runWithSource("const t = sql`unixepoch()`;\n");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /unixepoch\(\)/);
});
