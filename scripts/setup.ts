import { readFile, writeFile, access, chmod } from "node:fs/promises";
import { randomBytes } from "node:crypto";
const exists = async (path: string) => {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
};
if (!(await exists("config.local.json")))
  await writeFile(
    "config.local.json",
    await readFile("config.local.example.json"),
    { flag: "wx", mode: 0o600 },
  );
if (!(await exists(".env")))
  await writeFile(
    ".env",
    [
      "GATEWAY_CONFIG=config.local.json",
      "GATEWAY_API_KEY=" + randomBytes(32).toString("hex"),
      "GATEWAY_ADMIN_KEY=" + randomBytes(32).toString("hex"),
      "GATEWAY_DB=data/gateway.sqlite",
      "",
    ].join("\n"),
    { flag: "wx", mode: 0o600 },
  );
await chmod(".env", 0o600);
console.log(
  "Local configuration is ready. Run npm start. Keys are in .env (owner access only); they were not printed.",
);
