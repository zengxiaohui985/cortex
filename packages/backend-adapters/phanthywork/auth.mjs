import { createHash, randomUUID } from "node:crypto"
import { spawn } from "node:child_process"
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { homedir, userInfo } from "node:os"
import { join } from "node:path"

const SERVICE = "phanthy code-credentials"
const CLIENT_ID = "phanthy-code-cli"
const SCOPES = "org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload"
const TOKEN_ENDPOINT = "https://code.phanthy.com/oauth/token"
const SKEW_MS = 120_000
const LOCK_STALE_MS = 30_000

export function credentialsDirectory(env = process.env) {
  return (env.PHANTHY_CONFIG_DIR || join(homedir(), ".phanthy-code")).normalize("NFC")
}

export function keychainService(env = process.env) {
  if (!env.PHANTHY_CONFIG_DIR) return SERVICE
  return `${SERVICE}-${createHash("sha256").update(credentialsDirectory(env)).digest("hex").slice(0, 8)}`
}

export function keychainServiceCandidates(env = process.env) {
  if (env.PHANTHY_CONFIG_DIR) return [keychainService(env)]
  // Desktop always passes PHANTHY_CONFIG_DIR, including the default directory;
  // a separately launched plugin/service does not inherit that environment.
  return [...new Set([keychainService({ ...env, PHANTHY_CONFIG_DIR: credentialsDirectory(env) }), SERVICE])]
}

function keychainAccount(env, deps = {}) {
  if (env.USER != null) return env.USER
  try { return (deps.userInfoImpl || userInfo)().username }
  catch { return env.USERNAME || "claude-code-user" }
}

export function credentialsFile(env = process.env) {
  return join(credentialsDirectory(env), ".credentials.json")
}

function security(args) {
  return new Promise((resolve, reject) => {
    const child = spawn("security", args, { stdio: ["ignore", "pipe", "ignore"] })
    let output = ""
    const timeout = setTimeout(() => {
      child.kill()
      reject(Object.assign(new Error("读取或写入 Phanthy 钥匙串超时"), { code: "ETIMEDOUT" }))
    }, 5000)
    child.stdout.on("data", (chunk) => (output += chunk))
    child.once("error", (error) => { clearTimeout(timeout); reject(error) })
    child.once("close", (code) => {
      clearTimeout(timeout)
      code === 0 ? resolve(output) : reject(Object.assign(new Error(`security exited ${code}`), { code }))
    })
  })
}

function normalizeCredential(raw) {
  const value = raw?.claudeAiOauth ?? raw
  if (typeof value?.accessToken !== "string" || !value.accessToken.trim()) return null
  const expiresAt = value.expiresAt == null ? null : Number(value.expiresAt)
  if (expiresAt != null && !Number.isFinite(expiresAt)) return null
  return {
    accessToken: value.accessToken,
    refreshToken: value.refreshToken || null,
    expiresAt,
  }
}

async function readKeychain(env, deps) {
  if ((deps.platform || process.platform) !== "darwin") return null
  const account = keychainAccount(env, deps)
  for (const service of keychainServiceCandidates(env)) {
    try {
      const raw = await (deps.securityImpl || security)(["find-generic-password", "-a", account, "-w", "-s", service])
      const credential = normalizeCredential(JSON.parse(raw))
      if (credential) return { ...credential, source: "keychain", keychainService: service }
    } catch (error) {
      deps.onReadIssue?.({ source: "keychain", keychainService: service, code: error?.code || error?.name || "read_error" })
    }
  }
  return null
}

async function readCredentialFile(env, deps) {
  try {
    const credential = normalizeCredential(JSON.parse(await (deps.readFileImpl || readFile)(credentialsFile(env), "utf8")))
    return credential ? { ...credential, source: "file" } : null
  } catch (error) {
    deps.onReadIssue?.({ source: "file", code: error?.code || error?.name || "read_error" })
    return null
  }
}

export async function readCredentials(env = process.env, deps = {}) {
  if (env.PHANTHY_CODE_OAUTH_TOKEN?.trim()) {
    return { accessToken: env.PHANTHY_CODE_OAUTH_TOKEN, refreshToken: null, expiresAt: null, source: "environment" }
  }
  const keychain = await readKeychain(env, deps)
  if (isCredentialValid(keychain)) return keychain
  const file = await readCredentialFile(env, deps)
  if (isCredentialValid(file)) return file
  return keychain || file
}

async function atomicWrite(path, contents) {
  await mkdir(join(path, ".."), { recursive: true })
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, contents, { mode: 0o600 })
  if (process.platform !== "win32") await chmod(temporary, 0o600)
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await rename(temporary, path)
      return
    } catch (error) {
      if (process.platform === "win32" && ["EPERM", "EACCES", "EBUSY", "EEXIST"].includes(error?.code)) {
        await rm(path, { force: true })
      } else if (!["EPERM", "EACCES", "EBUSY"].includes(error?.code) || attempt === 4) {
        await rm(temporary, { force: true })
        throw error
      }
      await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)))
    }
  }
}

export async function writeCredentials(credential, env = process.env, deps = {}) {
  const payload = JSON.stringify({
    claudeAiOauth: {
      accessToken: credential.accessToken,
      refreshToken: credential.refreshToken || "",
      expiresAt: credential.expiresAt ?? null,
      scopes: SCOPES.split(" "),
    },
  })

  if ((deps.platform || process.platform) === "darwin" && credential.source !== "file") {
    const account = keychainAccount(env, deps)
    const service = keychainServiceCandidates(env).includes(credential.keychainService) ? credential.keychainService : keychainService(env)
    try {
      await (deps.securityImpl || security)(["add-generic-password", "-U", "-a", account, "-s", service, "-w", payload])
      return
    } catch {
      // The file mirror remains the portable source of truth in headless sessions.
    }
  }
  await atomicWrite(credentialsFile(env), payload)
}

export function isCredentialValid(credential, now = Date.now()) {
  return Boolean(typeof credential?.accessToken === "string" && credential.accessToken.trim()
    && (credential.expiresAt == null || (Number.isFinite(credential.expiresAt) && credential.expiresAt > now + SKEW_MS)))
}

export function credentialStatus(credential, now = Date.now()) {
  return {
    present: Boolean(credential?.accessToken), valid: isCredentialValid(credential, now),
    refreshable: Boolean(credential?.refreshToken), source: credential?.source || null,
    keychainService: credential?.keychainService || null, expiresAt: credential?.expiresAt ?? null,
  }
}

async function acquireRefreshLock(env = process.env) {
  const lockPath = join(credentialsDirectory(env), ".phanthywork-refresh.lock")
  await mkdir(credentialsDirectory(env), { recursive: true })
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    try {
      await mkdir(lockPath)
      await writeFile(join(lockPath, "owner.json"), JSON.stringify({ pid: process.pid, createdAt: Date.now() }))
      return async () => rm(lockPath, { recursive: true, force: true })
    } catch (error) {
      if (error?.code !== "EEXIST") throw error
      try {
        const details = await stat(lockPath)
        if (Date.now() - details.mtimeMs > LOCK_STALE_MS) {
          await rm(lockPath, { recursive: true, force: true })
          continue
        }
      } catch {
        continue
      }
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
  }
  throw new Error("等待 Phanthy 凭证刷新锁超时")
}

async function refreshCredential(refreshToken, fetchImpl = fetch) {
  const response = await fetchImpl(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: CLIENT_ID,
      scope: SCOPES,
    }),
  })
  if (!response.ok) throw new Error(`Phanthy Token 刷新失败（HTTP ${response.status}）`)
  const body = await response.json()
  if (!body?.access_token) throw new Error("Phanthy Token 刷新响应缺少 access_token")
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token || refreshToken,
    expiresAt: Date.now() + Number(body.expires_in || 1800) * 1000,
  }
}

export function createTokenProvider({ env = process.env, fetchImpl = fetch, readCredentialsImpl = readCredentials, writeCredentialsImpl = writeCredentials } = {}) {
  let cached = null
  let inflight = null

  async function resolve({ forceRefresh = false, rejectedToken = null } = {}) {
    if (!forceRefresh && (isCredentialValid(cached) || (cached?.accessToken && !cached.refreshToken))) return cached.accessToken
    const current = await readCredentialsImpl(env)
    if (!forceRefresh && (isCredentialValid(current) || (current?.accessToken && !current.refreshToken))) {
      cached = current
      return current.accessToken
    }

    const release = await acquireRefreshLock(env)
    try {
      const latest = await readCredentialsImpl(env)
      if (isCredentialValid(latest) && (!forceRefresh || (rejectedToken && latest.accessToken !== rejectedToken))) {
        cached = latest
        return latest.accessToken
      }
      if (!latest?.refreshToken) throw new Error("未找到 Phanthy 登录凭证，请先安装并登录 PhanthyCode 桌面客户端")
      try {
        const fresh = { ...await refreshCredential(latest.refreshToken, fetchImpl), source: latest.source, keychainService: latest.keychainService }
        await writeCredentialsImpl(fresh, env)
        cached = fresh
        return fresh.accessToken
      } catch (error) {
        // Another official client may just have rotated the single-use refresh token.
        for (let attempt = 0; attempt < 5; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 300))
          const rotated = await readCredentialsImpl(env)
          if (isCredentialValid(rotated)) {
            cached = rotated
            return rotated.accessToken
          }
          if (rotated?.refreshToken && rotated.refreshToken !== latest.refreshToken) {
            const fresh = { ...await refreshCredential(rotated.refreshToken, fetchImpl), source: rotated.source, keychainService: rotated.keychainService }
            await writeCredentialsImpl(fresh, env)
            cached = fresh
            return fresh.accessToken
          }
        }
        throw error
      }
    } finally {
      await release()
    }
  }

  return async function getValidToken(options = {}) {
    if (options.forceRefresh && inflight) await inflight
    if (!inflight) inflight = resolve(options).finally(() => (inflight = null))
    return inflight
  }
}
