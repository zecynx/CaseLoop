import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(
  new URL("./check-client-boundary.mjs", import.meta.url),
);

test("fails when a client imports core or cloudflare", () => {
  const root = mkdtempSync(join(tmpdir(), "cl-client-boundary-"));
  mkdirSync(join(root, "packages", "mcp", "src"), { recursive: true });
  writeFileSync(
    join(root, "packages", "mcp", "src", "bad.ts"),
    'import { x } from "@caseloop/core";\nimport "@cloudflare/workers-types";\n',
  );
  writeFileSync(
    join(root, "packages", "mcp", "package.json"),
    JSON.stringify({ dependencies: { "@caseloop/core": "workspace:*" } }),
  );
  const result = spawnSync(process.execPath, [script, root], {
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /@caseloop\/core/);
  assert.match(result.stderr, /@cloudflare\/\*/);
});

test("passes when clients only use api-client or external packages", () => {
  const root = mkdtempSync(join(tmpdir(), "cl-client-boundary-"));
  mkdirSync(join(root, "packages", "mcp", "src"), { recursive: true });
  writeFileSync(
    join(root, "packages", "mcp", "src", "ok.ts"),
    'import { createClient } from "@caseloop/api-client";\nimport { z } from "zod";\n',
  );
  writeFileSync(
    join(root, "packages", "mcp", "package.json"),
    JSON.stringify({
      dependencies: {
        "@caseloop/api-client": "workspace:*",
        zod: "^3.25.76",
      },
    }),
  );
  assert.equal(
    spawnSync(process.execPath, [script, root], { encoding: "utf8" }).status,
    0,
  );
});
