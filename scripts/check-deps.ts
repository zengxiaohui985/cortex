import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");

function walk(dir: string, exts: string[]): string[] {
  const out: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    if (name === "node_modules" || name === ".git" || name === "data") continue;
    const full = path.join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walk(full, exts));
    } else if (exts.some((e) => name.endsWith(e))) {
      out.push(full);
    }
  }
  return out;
}

const IMPORT_RE =
  /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;

const violations: string[] = [];

const PLATFORM_CHECK_ALLOWLIST = new Set([
  "packages/platform/src/os-guard.ts",
  "packages/platform/src/adapters/registry.ts",
]);
const DARWIN_ONLY_FILE = "packages/platform/src/adapters/darwin.ts";
const WIN32_ONLY_FILE = "packages/platform/src/adapters/win32.ts";

const PLATFORM_BRANCH_RE = /\b(?:process|os)\.platform\b/;
const DARWIN_SPECIFIC_RE =
  /\/Applications\/|\/opt\/homebrew|\/usr\/bin\/security|\/usr\/sbin\/lsof|\/bin\/ps|Library\/Application Support|\blaunchctl\b|\bLaunchAgents\b|\.app\//;
const WIN32_SPECIFIC_RE =
  /\bschtasks\b|\bwscript\.exe\b|\bnetstat\.exe\b|\bpowershell\.exe\b|\btaskkill\b|C:\\\\Windows|AppData\\\\Roaming|\bProtectedData\b|\.(?:cmd|bat)\b|\bUSERPROFILE\b|\bAPPDATA\b|\bLOCALAPPDATA\b|\bCOMSPEC\b|\bComSpec\b/;

function checkPlatformIsolation(rel: string, src: string): void {
  if (!PLATFORM_CHECK_ALLOWLIST.has(rel) && PLATFORM_BRANCH_RE.test(src)) {
    violations.push(
      `${rel}: forbidden direct platform check (process.platform / os.platform); use getPlatformAdapter()`,
    );
  }
  if (rel !== DARWIN_ONLY_FILE && DARWIN_SPECIFIC_RE.test(src)) {
    const match = src.match(DARWIN_SPECIFIC_RE)?.[0] ?? "macOS-specific literal";
    violations.push(
      `${rel}: forbidden macOS-specific reference "${match}" outside ${DARWIN_ONLY_FILE}`,
    );
  }
  if (rel !== WIN32_ONLY_FILE && WIN32_SPECIFIC_RE.test(src)) {
    const match = src.match(WIN32_SPECIFIC_RE)?.[0] ?? "Windows-specific literal";
    violations.push(
      `${rel}: forbidden Windows-specific reference "${match}" outside ${WIN32_ONLY_FILE}`,
    );
  }
}

function checkFile(fileAbs: string): void {
  const rel = path.relative(ROOT, fileAbs).replaceAll("\\", "/");
  const src = readFileSync(fileAbs, "utf8");
  checkPlatformIsolation(rel, src);
  const specs: string[] = [];
  let m: RegExpExecArray | null;
  IMPORT_RE.lastIndex = 0;
  while ((m = IMPORT_RE.exec(src)) !== null) {
    const spec = m[1] || m[2];
    if (spec) specs.push(spec);
  }

  for (const spec of specs) {
    const pkgBase = spec.startsWith("@cortex/")
      ? spec.split("/").slice(0, 2).join("/")
      : null;

    const relTarget = spec.startsWith(".")
      ? path.relative(ROOT, path.resolve(path.dirname(fileAbs), spec)).replaceAll("\\", "/")
      : null;
    const targetPkgMatch = relTarget ? /^packages\/([^/]+)\//.exec(relTarget) : null;
    const effectivePkg = pkgBase ?? (targetPkgMatch ? `@cortex/${targetPkgMatch[1]}` : null);

    // admin UI must never import node:* or packages/*
    if (rel.startsWith("apps/admin/")) {
      if (spec.startsWith("node:") || effectivePkg) {
        violations.push(`${rel}: forbidden import "${spec}" in admin UI`);
      }
      continue;
    }

    // packages/* must never import from apps/* or scripts/*
    if (rel.startsWith("packages/") && (/(?:^|\/)apps\//.test(spec) || relTarget?.startsWith("apps/"))) {
      violations.push(`${rel}: package must not import from apps ("${spec}")`);
    }
    // runtime never imports scripts/
    if ((rel.startsWith("packages/") || rel.startsWith("apps/")) && /(?:^|\/)scripts\//.test(spec)) {
      violations.push(`${rel}: runtime must not import scripts ("${spec}")`);
    }

    // L0 contracts: zero external or internal package imports
    if (rel.startsWith("packages/contracts/")) {
      if (!spec.startsWith(".") && !spec.startsWith("./") && !spec.startsWith("../")) {
        violations.push(`${rel}: L0 contracts must have zero external imports ("${spec}")`);
      } else if (spec.startsWith("../") || (targetPkgMatch && targetPkgMatch[1] !== "contracts")) {
        violations.push(`${rel}: L0 contracts must not escape package ("${spec}")`);
      }
      continue;
    }

    // L1 leaf packages: only @cortex/contracts and node:*
    const l1Match = /^packages\/(platform|storage|privacy)\//.exec(rel);
    if (l1Match) {
      if (effectivePkg && effectivePkg !== `@cortex/${l1Match[1]}` && effectivePkg !== "@cortex/contracts") {
        violations.push(`${rel}: L1 may only import @cortex/contracts ("${spec}")`);
      }
      continue;
    }

    // L2 protocol: pure, only @cortex/contracts
    if (rel.startsWith("packages/protocol/")) {
      if (spec.startsWith("node:")) {
        violations.push(`${rel}: L2 protocol must be pure (no "${spec}")`);
      }
      if (effectivePkg && effectivePkg !== "@cortex/protocol" && effectivePkg !== "@cortex/contracts") {
        violations.push(`${rel}: L2 protocol may only import @cortex/contracts ("${spec}")`);
      }
      continue;
    }

    // L2 session: L0 + L1 storage
    if (rel.startsWith("packages/session/")) {
      if (
        effectivePkg &&
        !["@cortex/session", "@cortex/contracts", "@cortex/storage"].includes(effectivePkg)
      ) {
        violations.push(`${rel}: L2 session forbidden import "${spec}"`);
      }
      continue;
    }

    // L2 control-plane: L0 + L1
    if (rel.startsWith("packages/control-plane/")) {
      if (
        effectivePkg &&
        ![
          "@cortex/control-plane",
          "@cortex/contracts",
          "@cortex/platform",
          "@cortex/storage",
          "@cortex/privacy",
        ].includes(effectivePkg)
      ) {
        violations.push(`${rel}: L2 control-plane forbidden import "${spec}"`);
      }
      continue;
    }

    // L3 backends: L0 + platform/privacy + L2 protocol (NO @cortex/storage); no cross-family imports
    if (rel.startsWith("packages/backends/")) {
      if (
        effectivePkg &&
        ![
          "@cortex/backends",
          "@cortex/contracts",
          "@cortex/platform",
          "@cortex/privacy",
          "@cortex/protocol",
        ].includes(effectivePkg)
      ) {
        violations.push(`${rel}: L3 backends forbidden import "${spec}"`);
      }
      const famMatch = /^packages\/backends\/src\/families\/([^/]+)\//.exec(rel);
      if (famMatch && relTarget) {
        const targetFam = /^packages\/backends\/src\/families\/([^/]+)\//.exec(relTarget);
        if (targetFam && targetFam[1] !== famMatch[1]) {
          violations.push(`${rel}: cross-family import forbidden ("${relTarget}")`);
        }
      }
      continue;
    }

    // L4 orchestrator: no L3 backends, no control-plane, no L5
    if (rel.startsWith("packages/orchestrator/")) {
      if (
        effectivePkg &&
        (effectivePkg === "@cortex/backends" || effectivePkg === "@cortex/control-plane")
      ) {
        violations.push(`${rel}: L4 orchestrator must not import "${spec}"`);
      }
      continue;
    }

    // Only apps/gateway/src/main.ts may import @cortex/backends
    if (rel.startsWith("apps/gateway/src/") && rel !== "apps/gateway/src/main.ts") {
      if (effectivePkg === "@cortex/backends" || spec.includes("packages/backends")) {
        violations.push(`${rel}: only apps/gateway/src/main.ts may import backends ("${spec}")`);
      }
    }
  }
}

const extraPlatformFiles = [
  path.join(ROOT, "scripts/service.ts"),
  path.join(ROOT, "scripts/run-tests.ts"),
];
const files = [
  ...walk(path.join(ROOT, "packages"), [".ts", ".mjs", ".js"]),
  ...walk(path.join(ROOT, "apps/gateway/src"), [".ts", ".mjs", ".js"]),
  ...walk(path.join(ROOT, "apps/admin/js"), [".js", ".mjs"]),
  ...extraPlatformFiles.filter((p) => {
    try {
      return statSync(p).isFile();
    } catch {
      return false;
    }
  }),
];

for (const f of files) {
  checkFile(f);
}

if (violations.length > 0) {
  console.error("Dependency check FAILED:");
  for (const v of violations) console.error("  -", v);
  process.exit(1);
}
console.log(`Dependency check OK (${files.length} files scanned, 0 violations)`);
