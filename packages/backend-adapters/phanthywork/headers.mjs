import { randomUUID } from "node:crypto"

export function createChatHeadersHook({
  getToken,
  projectId,
  logger = { log() {} },
  makeRequestId = randomUUID,
}) {
  return async (input, output) => {
    if (input.model?.providerID !== "phanthy") return
    const tokenStarted = performance.now()
    output.headers["authorization"] = `Bearer ${await getToken()}`
    logger.log(`session=${input.sessionID || "unknown"} phase=token model=${input.model?.id || "unknown"} elapsed=${Math.round(performance.now() - tokenStarted)}ms`)
    for (const name of Object.keys(output.headers)) {
      if (["x-phanthy-client-os", "x-phanthy-client", "x-phanthy-project"].includes(name.toLowerCase())) delete output.headers[name]
    }
    output.headers["x-phanthy-client-source"] = "cli"
    output.headers["x-phanthy-client"] = "cli"
    if (typeof projectId === "string" && projectId.trim().length > 0 && !/[\x00-\x1f\x7f]/.test(projectId)) {
      output.headers["x-phanthy-project"] = projectId
    }
    output.headers["x-phanthy-product"] = "phanthy_code"
    if (typeof input.sessionID === "string" && input.sessionID.length > 0) {
      output.headers["x-phanthy-session"] = input.sessionID
    }
    const requestId = makeRequestId()
    output.headers["x-phanthy-request"] = requestId
    // Keep the same ID for the official gateway mapping and local diagnostics.
    output.headers["x-client-request-id"] = requestId
  }
}
