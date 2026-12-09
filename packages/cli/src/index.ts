#!/usr/bin/env node
import { writeSync } from "node:fs";
import { homedir } from "node:os";
import { run, type RunDeps } from "./commands.js";

const deps: RunDeps = {
  stdout: (line) => {
    writeSync(1, line);
  },
  stderr: (line) => {
    writeSync(2, line);
  },
  cwd: process.cwd(),
  env: process.env,
  homedir: homedir(),
};

run(process.argv.slice(2), deps).then(
  (code) => {
    process.exit(code);
  },
  (error: unknown) => {
    writeSync(2, `${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  },
);
