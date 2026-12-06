import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, relative, isAbsolute } from "node:path";
const manifest = JSON.parse(
  await readFile(new URL("./minimax-manifest.json", import.meta.url), "utf8"),
);
/** Validate installed package identity and the module layout we actually use, never a release number. */
export async function verifyMiniMaxPackage(cli) {
  const entry = await realpath(cli);
  const root = dirname(entry);
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  if (
    pkg.name !== manifest.package ||
    typeof pkg.version !== "string" ||
    !pkg.version
  )
    throw new Error("Invalid MiniMax CLI package identity");
  for (const name of ["package.json", ...manifest.requiredFiles]) {
    const file = await realpath(join(root, name));
    const location = relative(root, file);
    const info = await stat(file);
    if (
      location.startsWith("..") ||
      isAbsolute(location) ||
      !info.isFile() ||
      (process.getuid && info.uid !== process.getuid() && info.uid !== 0)
    )
      throw new Error("Unsafe MiniMax CLI package path");
  }
  return { root, cli: entry, version: pkg.version };
}
