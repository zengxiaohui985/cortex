import { discoverDesktopGateway, LOGICAL_BASE_URL, validateGatewayUrl } from "./gateway.mjs"

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/
const validVersion = (value) => typeof value === "string" && value.length <= 128 && !/[\x00-\x20\x7f]/.test(value) && SEMVER.test(value)
const bounded = (value, fallback, maximum = Infinity) => Number.isFinite(value) && value > 0 ? Math.min(value, maximum) : fallback
const failure = (code) => Object.assign(new Error(code), { identityReason: code })

function gatewayKey(gateway) {
  if (gateway?.source !== "desktop-process" || !Number.isSafeInteger(gateway.pid) || gateway.pid <= 0 ||
      !Number.isInteger(gateway.controlPort) || gateway.controlPort < 1 || gateway.controlPort > 65535) return
  try {
    const baseURL = validateGatewayUrl(gateway.baseURL)
    if (Number(new URL(baseURL).port) === gateway.controlPort) return
    return { pid: gateway.pid, controlPort: gateway.controlPort, baseURL }
  } catch {}
}

const sameGateway = (first, second) => Boolean(first && second && first.pid === second.pid &&
  first.controlPort === second.controlPort && first.baseURL === second.baseURL)

function withAbort(promise, signal) {
  signal.throwIfAborted()
  let abort
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
  })
  return Promise.race([promise, cancelled]).finally(() => signal.removeEventListener("abort", abort))
}

async function readStatus(response, signal, maxBytes) {
  const declaredLength = Number(response.headers.get("content-length"))
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    void response.body?.cancel().catch(() => {})
    throw failure("response-too-large")
  }
  if (!response.body?.getReader) throw failure("invalid-response")
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await withAbort(reader.read(), signal)
      if (done) break
      total += value.byteLength
      if (total > maxBytes) throw failure("response-too-large")
      chunks.push(value)
    }
    const body = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength }
    try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)) }
    catch { throw failure("invalid-response") }
  } catch (error) {
    void reader.cancel().catch(() => {})
    throw error
  } finally {
    try { reader.releaseLock() } catch {}
  }
}

/** Cache the desktop's reported Codeo version, not a verified managed-runtime version. */
export function createClientIdentityProvider({
  env = process.env,
  discover = discoverDesktopGateway,
  fetchImpl = fetch,
  now = Date.now,
  logger = { log() {} },
  cacheTtlMs = 60_000,
  failureTtlMs = 10_000,
  timeoutMs = 8_000,
  maxBytes = 65_536,
} = {}) {
  const successTtl = bounded(cacheTtlMs, 60_000)
  const failureTtl = bounded(failureTtlMs, 10_000)
  const timeout = bounded(timeoutMs, 8_000, 8_000)
  const bodyLimit = bounded(maxBytes, 65_536, 65_536)
  const clock = () => { try { const value = now(); return Number.isFinite(value) ? value : Date.now() } catch { return Date.now() } }
  const fallback = (reason, key) => {
    let version
    try { version = env.PHANTHY_CODEO_VERSION } catch {}
    return validVersion(version)
      ? { source: "manual", version, userAgent: `phanthy-codeo/${version}`, reason, ...(key ? { gatewayKey: { ...key } } : {}) }
      : { source: "sdk-default", reason, ...(key ? { gatewayKey: { ...key } } : {}) }
  }
  let snapshot = fallback("not-yet-checked")
  let expiresAt = 0
  let inflight
  let requestedGateway
  let forceAfterCurrent = false
  const safeSnapshot = () => ({ ...snapshot, ...(snapshot.gatewayKey ? { gatewayKey: { ...snapshot.gatewayKey } } : {}), expiresAt, refreshing: Boolean(inflight) })
  const log = () => { try { logger.log(`phase=client_identity source=${snapshot.source} reason=${snapshot.reason || "ok"}`) } catch {} }

  function refresh({ force = false } = {}) {
    if (inflight) {
      if (force && requestedGateway) forceAfterCurrent = true
      return inflight
    }
    if (!force && clock() < expiresAt) return Promise.resolve(safeSnapshot())
    inflight = Promise.resolve().then(async () => {
      let key
      let controller
      let timer
      try {
        // Discovery is fresh for each real probe; do not scan CLI packages or read credentials.
        key = gatewayKey(await discover({ env }))
        if (!key) throw failure("untrusted-gateway")
        controller = new AbortController()
        timer = setTimeout(() => controller.abort(failure("timeout")), timeout)
        const response = await withAbort(fetchImpl(`http://127.0.0.1:${key.controlPort}/api/cli/status`, {
          method: "GET", redirect: "error", credentials: "omit", signal: controller.signal,
        }), controller.signal)
        if (!response.ok || response.redirected) {
          void response.body?.cancel().catch(() => {})
          throw failure("http-error")
        }
        const status = await readStatus(response, controller.signal, bodyLimit)
        if (!status || typeof status !== "object" || Array.isArray(status)) throw failure("invalid-response")
        if (status.target !== "phanthy-codeo") throw failure("unsupported-target")
        if (status.installed !== true) throw failure("not-installed")
        if (status.updating === true || status.status === "updating") throw failure("status-updating")
        if (status.error != null) throw failure("status-error")
        if (!validVersion(status.version)) throw failure("invalid-version")
        snapshot = { source: "desktop-status", version: status.version,
          userAgent: `phanthy-codeo/${status.version}`, gatewayKey: key }
        expiresAt = clock() + successTtl
      } catch (error) {
        snapshot = fallback(error?.identityReason || "unavailable", key || snapshot.gatewayKey)
        expiresAt = clock() + failureTtl
      } finally {
        clearTimeout(timer)
        log()
      }
      return safeSnapshot()
    }).catch(() => {
      snapshot = fallback("unavailable")
      expiresAt = clock() + failureTtl
      return safeSnapshot()
    }).finally(() => {
      inflight = undefined
      const retry = forceAfterCurrent && requestedGateway && !sameGateway(snapshot.gatewayKey, requestedGateway)
      forceAfterCurrent = false
      if (retry) void refresh({ force: true })
    })
    return inflight
  }

  function getUserAgent(gateway) {
    const key = gatewayKey(gateway)
    if (!key) {
      if (clock() >= expiresAt) void refresh()
      return fallback("untrusted-gateway").userAgent
    }
    requestedGateway = key
    if (snapshot.gatewayKey && !sameGateway(snapshot.gatewayKey, key)) {
      snapshot = fallback("gateway-changed", key)
      expiresAt = 0
      void refresh({ force: true })
      return snapshot.userAgent
    }
    if (clock() >= expiresAt) void refresh()
    if (snapshot.source === "desktop-status" && sameGateway(snapshot.gatewayKey, key)) return snapshot.userAgent
    return fallback(snapshot.reason, key).userAgent
  }

  return { refresh, getUserAgent, getStatus: safeSnapshot }
}

/** Apply the selected UA and matching device metadata after SDK decoration. */
export function createClientIdentityFetch({ gatewayFetch, identity, buildDeviceHeader, logger = { log() {} } }) {
  return async (input, init) => {
    const request = new Request(input, init)
    request.signal.throwIfAborted()
    const url = new URL(request.url)
    if (url.origin !== new URL(LOGICAL_BASE_URL).origin || !url.pathname.startsWith("/v1/")) return gatewayFetch(request)
    const gateway = await gatewayFetch.resolveGateway(request.signal)
    request.signal.throwIfAborted()
    const userAgent = identity.getUserAgent(gateway)
    const cliVersion = typeof userAgent === "string" && userAgent.startsWith("phanthy-codeo/") ? userAgent.slice("phanthy-codeo/".length) : undefined
    const headers = new Headers(request.headers)
    headers.delete("x-phanthy-client-os")
    if (validVersion(cliVersion)) headers.set("user-agent", userAgent)
    if (typeof buildDeviceHeader === "function" && url.pathname === "/v1/chat/completions") {
      // Device metadata belongs to this host and the exact version selected for this request.
      headers.delete("x-phanthy-cli-device")
      let reason
      if (validVersion(cliVersion)) {
        try {
          const device = buildDeviceHeader({ cliVersion, signal: request.signal })
          if (typeof device !== "string" || !/^[A-Za-z0-9_-]+$/.test(device)) throw new Error("invalid-device-header")
          headers.set("x-phanthy-cli-device", device)
        } catch { reason = "generation-failed" }
      } else reason = "unknown-codeo-version"
      if (reason) { try { logger.log(`phase=client_device reason=${reason}`) } catch {} }
    }
    request.signal.throwIfAborted()
    return gatewayFetch(new Request(request, { headers, signal: request.signal }))
  }
}
