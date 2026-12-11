import { readFile, readdir, realpath, stat, open } from "node:fs/promises";
import { join, relative, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { installedTraeStorageCodec } from "./trae-storage-codec.mjs";
import { assertPrivateOwner, readOwnedPrivateFile } from "./local-client-files.mjs";
import {
  findTraeDataDir,
  findTraeDesktopApp,
  resolveElectronResourcesDir,
} from "./platform-helpers.mjs";
import contract from "./checkin-contract.cjs";
const base = "https://api.trae.cn/trae/api/v2/ug/checkin_credits/";
/** Read only the official device-init metadata. New TRAE releases remove the legacy JSON field. */
export async function readRegisteredTraeDevice(
  root = join(findTraeDataDir(), "logs"),
) {
  const canonical = await realpath(root);
  const sessions = (await readdir(canonical, { withFileTypes: true }))
    .filter((e) => e.isDirectory() && /^\d{8}T\d{6}$/.test(e.name))
    .map((e) => e.name)
    .sort()
    .reverse();
  if (!sessions.length) throw Error("device_unavailable");
  // Never fall back to an earlier run: it could contain a superseded registration.
  const file = await realpath(join(canonical, sessions[0], "main.log"));
  const location = relative(canonical, file),
    info = await stat(file);
  if (location.startsWith("..") || isAbsolute(location) || !info.isFile())
    throw Error("device_unavailable");
  await assertPrivateOwner(file, info).catch(() => {
    throw Error("device_unavailable");
  });
  const handle = await open(file, "r");
  try {
    const size = 262144;
    const head = Buffer.alloc(Math.min(size, info.size));
    const tail = Buffer.alloc(Math.min(size, info.size));
    await handle.read(head, 0, head.length, 0);
    await handle.read(tail, 0, tail.length, Math.max(0, info.size - size));
    const matches = [
      ...(head.toString("utf8") + "\n" + tail.toString("utf8")).matchAll(
        /\[ICDRS\] \(init\) initialization done, did: ([A-Za-z0-9_-]{1,200}), ldid: [^,\s]+, rdid: [^\s]+/g,
      ),
    ];
    const device = matches.at(-1)?.[1];
    if (!device || device === "0") throw Error("device_unavailable");
    return device;
  } finally {
    await handle.close();
  }
}
export async function queryTraeCheckin(input, io = {}) {
  if ((io.enabled ?? process.env.CORTEX_TRAE_CHECKIN === "1") !== true)
    throw Error("authorization_required");
  if (!["status", "claim"].includes(input?.action))
    throw Error("invalid_operation");
  const read = io.readFile ?? readFile;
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
  const stored = state["iCubeAuthInfo://icube.cloudide"];
  if (typeof stored !== "string") throw Error("login_required");
  const codec = await (io.codec ?? installedTraeStorageCodec)(app, plat);
  const login = JSON.parse(await codec.decode(stored));
  if (
    login?.account?.scope !== "marscode" ||
    typeof login.token !== "string" ||
    !login.token ||
    /[\r\n]/.test(login.token)
  )
    throw Error("login_required");
  const account = contract.identity(
    input.salt,
    "trae",
    login.userId ?? login.account?.uid,
  );
  contract.expected(account, input);
  // Prefer the legacy registration if present; otherwise use the ID actually
  // reported by the current official SDK initialization. Never register a new ID.
  const device =
    state.device_id ??
    (await (
      io.deviceId ?? (() => readRegisteredTraeDevice(join(dataDir, "logs")))
    )());
  if (
    typeof device !== "string" ||
    !device ||
    device === "0" ||
    /[\r\n]/.test(device)
  )
    throw Error("device_unavailable");
  const productPath =
    io.layout?.product ??
    join(resolveElectronResourcesDir(app, plat), "app", "product.json");
  const product = JSON.parse(await read(productPath, "utf8"));
  const solo = ["SOLO_CN", "SOLO_I18N", "SOLO_CN_ENTERPRISE"].includes(
    product.packageType,
  );
  const request = async (action) => {
    const r = await (io.fetch ?? fetch)(base + action, {
      method: "POST",
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(15000),
      headers: {
        "Content-Type": "application/json",
        Authorization: "Cloud-IDE-JWT " + login.token,
        "x-device-id": device,
      },
      body: JSON.stringify({ req_source: solo ? 2 : 1 }),
    });
    if (!r.ok) {
      await r.body?.cancel();
      throw Error("official_checkin_unavailable");
    }
    const reader = r.body?.getReader();
    if (!reader) throw Error("invalid_response");
    let size = 0;
    const chunks = [];
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 65536) throw Error("response_too_large");
        chunks.push(value);
      }
    } catch (e) {
      await reader.cancel().catch(() => {});
      throw e;
    } finally {
      reader.releaseLock();
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  };
  const before = contract.traeSnapshot(await request("status"), account);
  if (input.action === "status" || before.status !== "available") return before;
  contract.expected(account, input);
  const claim = await request("claim");
  if (typeof claim?.code === "number" && claim.code !== 0)
    throw Error("claim_unconfirmed");
  const after = contract.traeSnapshot(await request("status"), account);
  if (after.status !== "claimed") throw Error("claim_unconfirmed");
  // A generic success flag alone does not prove the amount awarded.
  return {
    ...after,
    earnedPoints: contract.points(claim?.data?.credits ?? claim?.credits),
  };
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const output = process.stdout.write.bind(process.stdout);
  process.stdout.write = () => true;
  process.stderr.write = () => true;
  try {
    let raw = "";
    for await (const chunk of process.stdin) {
      raw += chunk;
      if (raw.length > 8192) throw Error();
    }
    const snapshot = await queryTraeCheckin(JSON.parse(raw));
    output(JSON.stringify({ ok: true, snapshot }) + "\n");
  } catch {
    output(
      JSON.stringify({ ok: false, code: "trae_checkin_unavailable" }) + "\n",
    );
    process.exitCode = 1;
  }
}
