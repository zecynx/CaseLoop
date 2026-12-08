#!/usr/bin/env node
// Client-package boundary gate. Published/shared clients may talk to the REST
// API over HTTP but must never import server-side workspace code or Cloudflare
// bindings. Scans packages/{api-client,cli,mcp}/src and their package.json
// dependency fields. `@caseloop/api-client` is allowed (CLI/MCP build on it).
// Optional first argument overrides the repository root (used by tests).

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = process.argv[2]
  ? resolve(process.argv[2])
  : join(dirname(fileURLToPath(import.meta.url)), "..");

const CLIENT_PACKAGES = ["api-client", "cli", "mcp"];
const BANNED_PREFIXES = [
  "@caseloop/core",
  "@caseloop/worker",
  "@caseloop/web",
];
const DEP_FIELDS = ["dependencies", "devDependencies", "peerDependencies"];

function bannedImportRule(specifier) {
  if (specifier.startsWith("@cloudflare/")) return "@cloudflare/*";
  for (const prefix of BANNED_PREFIXES) {
    if (specifier === prefix || specifier.startsWith(`${prefix}/`)) {
      return prefix;
    }
  }
  return null;
}

function collectTypeScriptFiles(dir) {
  const files = [];
  if (!existsSync(dir)) return files;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectTypeScriptFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(fullPath);
    }
  }
  return files;
}

function toPosixPath(file) {
  return relative(repoRoot, file).split(sep).join("/");
}

const MODULE_SPECIFIER =
  /(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*)["']([^"']+)["']/g;

const violations = [];

for (const packageName of CLIENT_PACKAGES) {
  const packageRoot = join(repoRoot, "packages", packageName);
  const srcRoot = join(packageRoot, "src");

  for (const file of collectTypeScriptFiles(srcRoot)) {
    const relPath = toPosixPath(file);
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, index) => {
      MODULE_SPECIFIER.lastIndex = 0;
      for (const match of line.matchAll(MODULE_SPECIFIER)) {
        const rule = bannedImportRule(match[1]);
        if (rule) {
          violations.push(`${relPath}:${index + 1}: ${rule}`);
        }
      }
    });
  }

  const manifestPath = join(packageRoot, "package.json");
  if (!existsSync(manifestPath)) continue;
  const manifestText = readFileSync(manifestPath, "utf8");
  const manifestLines = manifestText.split("\n");
  const manifest = JSON.parse(manifestText);
  for (const field of DEP_FIELDS) {
    for (const dependency of Object.keys(manifest[field] ?? {})) {
      const rule = bannedImportRule(dependency);
      if (rule === null) continue;
      const lineIndex = manifestLines.findIndex((line) =>
        line.includes(`"${dependency}"`),
      );
      const lineNumber = lineIndex === -1 ? 1 : lineIndex + 1;
      violations.push(`${toPosixPath(manifestPath)}:${lineNumber}: ${rule}`);
    }
  }
}

if (violations.length > 0) {
  console.error(violations.join("\n"));
  process.exit(1);
}

console.log("client boundary check passed");
