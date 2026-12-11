import { join } from "node:path";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import { verifyMiniMaxPackage } from "./minimax-runtime.mjs";
import contract from "./checkin-contract.cjs";
const output = process.stdout.write.bind(process.stdout);
process.stdout.write = () => true;
process.stderr.write = () => true;
let runtime, shutdown;
try {
  let raw = "";
  for await (const b of process.stdin) {
    raw += b;
    if (raw.length > 8192) throw Error();
  }
  const input = JSON.parse(raw);
  if (!["status", "claim"].includes(input.action)) throw Error();
  const artifact = await verifyMiniMaxPackage(process.argv[2]);
  const dataDir = process.env.MINIMAX_DATA_DIR || join(homedir(), ".minimax");
  const bootstrap = await import(
    pathToFileURL(join(artifact.root, "chunks/chunk-KFDJUZHD.js")).href
  );
  if (typeof bootstrap.x !== "function") throw Error();
  bootstrap.x({
    dataDir,
    ...(process.env.MAVIS_REGION
      ? { runtimeRegion: process.env.MAVIS_REGION }
      : {}),
  });
  const api = await import(
    pathToFileURL(join(artifact.root, "chunks/chunk-NKM4MNXZ.js")).href
  );
  shutdown = api.k;
  runtime = await api.j({
    dataDir,
    workspaceDir: process.cwd(),
    version: artifact.version,
    surface: "inspection",
    contextMode: "lightweight",
    startupExecutionPolicy: "quarantined",
    diagnosticUploadsEnabled: false,
  });
  const controller = runtime.adapter.dailyCheckin;
  const gateway = controller?.gateway;
  if (
    typeof gateway?.getSigninPanel !== "function" ||
    typeof runtime.adapter.runDailyCheckin !== "function"
  )
    throw Error();
  const panel = await gateway.getSigninPanel();
  const account = contract.identity(
    input.salt,
    "minimax",
    gateway.statusAccountKey,
  );
  contract.expected(account, input);
  let snapshot = contract.miniMaxSnapshot(panel, account);
  if (input.action === "claim" && snapshot.status === "available") {
    // Keep the account captured by getSigninPanel bound to this claim. The official
    // gateway rejects an identity change before POST instead of restarting on a new account.
    const result = await gateway.claimSignin();
    if (result.claim_result === 1)
      snapshot = {
        ...contract.miniMaxSnapshot(result.panel, account),
        status: "claimed",
        earnedPoints: contract.points(result.points),
        expiresAt:
          typeof result.expire_at_ms === "number"
            ? new Date(result.expire_at_ms).toISOString()
            : null,
      };
    else if (result.claim_result === 2)
      snapshot = {
        ...contract.miniMaxSnapshot(result.panel, account),
        status: "claimed",
        earnedPoints: null,
      };
    else throw Error("claim_unconfirmed");
  }
  output(JSON.stringify({ ok: true, snapshot }) + "\n");
} catch (error) {
  output(
    JSON.stringify({ ok: false, code: contract.failureCode(error) }) + "\n",
  );
  process.exitCode = 1;
} finally {
  if (runtime && typeof shutdown === "function")
    await shutdown(runtime, { shutdownTimeoutMs: 3000 }).catch(() => {});
}
