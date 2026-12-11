// Explicitly authorized Trae CN quota reader. Credentials never leave this child
// except in the Authorization header sent to the one fixed official endpoint.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { installedTraeStorageCodec } from "./trae-storage-codec.mjs";
import { readOwnedPrivateFile } from "./local-client-files.mjs";
import {
  findTraeDataDir,
  findTraeDesktopApp,
  resolveElectronResourcesDir,
} from "./platform-helpers.mjs";
import { resourceLimits } from "../core/resource-limits.ts";

export const traeCreditEndpoint =
  "https://api.trae.cn/trae/api/v2/pay/ide_user_ent_usage";
const stateKey = "iCubeAuthInfo://icube.cloudide";
const num = (n) =>
  typeof n === "number" &&
  Number.isFinite(n) &&
  Math.abs(n) <= Number.MAX_SAFE_INTEGER
    ? n
    : null;
const text = (s) =>
  typeof s === "string"
    ? s.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 120)
    : null;

export function sanitizeTraeCredits(raw) {
  if (
    !raw ||
    (raw.code !== undefined && raw.code !== 0) ||
    num(raw.total_balance) === null ||
    !Array.isArray(raw.balance_summary)
  )
    throw new Error("Invalid official quota response");
  return {
    totalBalance: num(raw.total_balance),
    checkedAt: new Date().toISOString(),
    isCreditsBilling: raw.is_credits_billing === true,
    // These are quota buckets, never account/user identity or payment details.
    packs: (Array.isArray(raw.user_entitlement_pack_list)
      ? raw.user_entitlement_pack_list
      : []
    ).map((pack) => {
      if (
        !pack ||
        typeof pack !== "object" ||
        (pack.usage?.credits_amount != null &&
          num(pack.usage.credits_amount) === null)
      )
        throw new Error("Invalid official quota pack");
      return {
        name: text(pack.display_desc),
        total: num(pack.entitlement_base_info?.quota?.credits_limit),
        used: num(pack.usage?.credits_amount),
        expiresAt: num(
          pack.expire_time ?? pack.entitlement_base_info?.end_time,
        ),
      };
    }),
  };
}

export async function queryTraeCredits(io = {}) {
  if ((io.enabled ?? process.env.CORTEX_TRAE_CREDITS === "1") !== true)
    throw new Error("Explicit quota credential authorization is not enabled");
  const read = io.readFile ?? readFile;
  const codecLoader = io.codec ?? installedTraeStorageCodec;
  const request = io.fetch ?? fetch;
  const plat = io.platform ?? process.platform;
  const app =
    io.layout?.root ?? io.app ?? findTraeDesktopApp({ platform: plat, env: io.env });
  const dataDir =
    io.layout?.data ?? io.dataDir ?? findTraeDataDir({ platform: plat, env: io.env });
  const storagePath = join(dataDir, "User", "globalStorage", "storage.json");
  const state = JSON.parse(
    await (io.readFile
      ? read(storagePath, "utf8")
      : readOwnedPrivateFile(storagePath)),
  );
  const stored = state[stateKey];
  if (typeof stored !== "string" || !stored)
    throw new Error("Authorized login record unavailable");
  const codec = await codecLoader(app, plat);
  const login = JSON.parse(await codec.decode(stored));
  if (
    login?.account?.scope !== "marscode" ||
    typeof login.token !== "string" ||
    !login.token ||
    /[\r\n]/.test(login.token)
  )
    throw new Error("Approved personal Trae login unavailable");
  const productPath =
    io.layout?.product ??
    join(resolveElectronResourcesDir(app, plat), "app", "product.json");
  const product = JSON.parse(await read(productPath, "utf8"));
  const solo = ["SOLO_CN", "SOLO_I18N", "SOLO_CN_ENTERPRISE"].includes(
    product.packageType,
  );
  const signal = AbortSignal.timeout(15000);
  const response = await request(traeCreditEndpoint, {
    method: "POST",
    redirect: "error",
    credentials: "omit",
    signal,
    headers: {
      "Content-Type": "application/json",
      Authorization: "Cloud-IDE-JWT " + login.token,
    },
    body: JSON.stringify({ require_usage: true, req_source: solo ? 2 : 1 }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("Official quota unavailable");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Official quota unavailable");
  let bytes = 0;
  const chunks = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > resourceLimits.upstreamBytes)
        throw new Error("Quota response too large");
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  return sanitizeTraeCredits(
    JSON.parse(Buffer.concat(chunks).toString("utf8")),
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    console.log(JSON.stringify({ ok: true, quota: await queryTraeCredits() }));
  } catch {
    // Never print raw fetch errors, a malformed credential record, or its stack.
    console.log(
      JSON.stringify({ ok: false, code: "trae_credits_unavailable" }),
    );
    process.exitCode = 1;
  }
}
