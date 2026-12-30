#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEST_DIRS = ["tests/unit", "tests/contract", "tests/integration"];

function collectTestFiles(dirAbs: string): string[] {
  if (!existsSync(dirAbs)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dirAbs).sort()) {
    const full = path.join(dirAbs, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...collectTestFiles(full));
    } else if (name.endsWith(".test.ts")) {
      out.push(path.relative(ROOT, full));
    }
  }
  return out;
}

const files = TEST_DIRS.flatMap((d) => collectTestFiles(path.join(ROOT, d)));
if (files.length === 0) {
  console.error("No test files found.");
  process.exit(1);
}

const res = spawnSync(process.execPath, ["--test", ...files], {
  cwd: ROOT,
  stdio: "inherit",
});
process.exit(res.status ?? 1);
