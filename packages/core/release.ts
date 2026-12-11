import { readFile, readdir } from "node:fs/promises";
import { join, extname } from "node:path";
import { createHash } from "node:crypto";
export async function codeFingerprint(root: string) {
  const files: Record<string, string> = {};
  const extensions = new Set([
    ".ts",
    ".tsx",
    ".js",
    ".cjs",
    ".mjs",
    ".mts",
    ".json",
    ".html",
    ".css",
    ".py",
  ]);
  const hash = (value: Buffer | string) =>
    createHash("sha256").update(value).digest("hex");
  const walk = async (relative: string) => {
    for (const entry of await readdir(join(root, relative), {
      withFileTypes: true,
    })) {
      if (
        entry.name.startsWith(".") ||
        ["node_modules", "__pycache__"].includes(entry.name)
      )
        continue;
      const p = relative + "/" + entry.name;
      if (entry.isDirectory()) await walk(p);
      else if (entry.isFile() && extensions.has(extname(entry.name)))
        files[p] = hash(await readFile(join(root, p)));
    }
  };
  for (const directory of [
    "apps",
    "packages",
    "scripts",
    "tests",
    "integrations",
  ]) {
    if (directory === "integrations") {
      try {
        await readdir(join(root, directory));
      } catch (error: any) {
        if (error?.code !== "ENOENT") throw error;
        // Optional legacy plugin directory: record its absence so restoring
        // it or adding code still invalidates an earlier verification.
        files["integrations/.directory-state"] = hash("absent");
        continue;
      }
      files["integrations/.directory-state"] = hash("present");
    }
    await walk(directory);
  }
  for (const f of ["package.json", "package-lock.json", "tsconfig.json"])
    files[f] = hash(await readFile(join(root, f)));
  const sorted = Object.fromEntries(
    Object.entries(files).sort(([a], [b]) => a.localeCompare(b)),
  );
  return { fingerprint: hash(JSON.stringify(sorted)), files: sorted };
}
export async function releaseVerification(root: string, reportPath: string) {
  try {
    const report = JSON.parse(await readFile(reportPath, "utf8"));
    const current = await codeFingerprint(root);
    return {
      status:
        report.passed === true &&
        report.profile === "full" &&
        report.fingerprint === current.fingerprint
          ? "verified"
          : "changed_or_incomplete",
      verifiedAt: report.verifiedAt ?? null,
      checks: Array.isArray(report.checks)
        ? report.checks.map((c: any) => ({
            name: c.name,
            passed: c.passed === true,
          }))
        : [],
      cloudInference: report.cloudInference === true,
    };
  } catch {
    return {
      status: "missing",
      verifiedAt: null,
      checks: [],
      cloudInference: false,
    };
  }
}
