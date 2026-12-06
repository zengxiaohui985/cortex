// Intentional user-operated key reveal. Never invoked by diagnostics or tests.
import { readFile } from "node:fs/promises";
const name =
  process.argv[2] === "admin"
    ? "GATEWAY_ADMIN_KEY"
    : process.argv[2] === "inference"
      ? "GATEWAY_API_KEY"
      : null;
if (!name) throw new Error("Usage: npm run key -- admin|inference");
const value = (await readFile(".env", "utf8"))
  .split("\n")
  .find((line) => line.startsWith(name + "="))
  ?.slice(name.length + 1);
if (!value) throw new Error("Run npm run setup first");
process.stdout.write(value + "\n");
