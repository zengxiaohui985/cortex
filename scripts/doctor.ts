import { readFile } from "node:fs/promises";
import { ReadinessService } from "../packages/core/readiness.ts";
import { validateConfig } from "../packages/core/config.ts";
const config = validateConfig(
  JSON.parse(
    await readFile(process.env.GATEWAY_CONFIG ?? "config.local.json", "utf8"),
  ),
);
const report = await new ReadinessService().report(config.aliases, true);
console.log(JSON.stringify(report, null, 2));
if (!report.ready) process.exitCode = 1;
