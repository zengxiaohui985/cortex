import * as nodeOs from "node:os"
import { execFileSync } from "node:child_process"

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/

function username(os) {
  try { return os.userInfo().username } catch { return null }
}

function networkInterfaces(os) {
  try {
    return Object.entries(os.networkInterfaces()).flatMap(([name, entries]) => (entries ?? []).map((entry) => ({
      name,
      address: entry.address,
      family: String(entry.family),
      internal: entry.internal,
      cidr: entry.cidr,
      netmask: entry.netmask,
      mac: entry.mac,
      scopeid: entry.scopeid,
    })))
  } catch { return [] }
}

function commandLines(execFile, command, args) {
  try {
    return execFile(command, args, {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 500, windowsHide: true,
    }).split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, 80)
  } catch { return [] }
}

function routes(os, execFile) {
  if (os.platform() === "linux") return commandLines(execFile, "ip", ["route"])
  if (os.platform() === "darwin") return commandLines(execFile, "route", ["-n", "get", "default"])
  if (os.platform() === "win32") return commandLines(execFile, "route", ["print", "-4"])
  return []
}

function defaultGateway(lines) {
  return lines.map((line) =>
    line.match(/^default\s+via\s+((?:\d{1,3}\.){3}\d{1,3})\b/)?.[1] ??
    line.match(/^gateway:\s*((?:\d{1,3}\.){3}\d{1,3})\b/)?.[1] ??
    line.match(/^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+((?:\d{1,3}\.){3}\d{1,3})\b/)?.[1],
  ).find((address) => address !== undefined) ?? null
}

function ipv4Addresses(value) {
  if (typeof value !== "string") return []
  return value.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g) ?? []
}

function validIpv4(value) {
  const parts = value.split(".")
  return parts.length === 4 && parts.every((part) => /^\d+$/.test(part) && Number(part) >= 0 && Number(part) <= 255)
}

/** Match the Codeo device payload without reading identity or credential stores. */
export function createDevicePayload({ cliVersion, os = nodeOs, execFile = execFileSync, now = () => new Date() } = {}) {
  if (typeof cliVersion !== "string" || cliVersion.length > 128 || /[\x00-\x1f\x7f]/.test(cliVersion) || !SEMVER.test(cliVersion)) {
    throw new TypeError("A valid Codeo CLI version is required")
  }
  const routeLines = routes(os, execFile)
  const interfaces = networkInterfaces(os)
  const gateway = defaultGateway(routeLines)
  const ipCandidates = [
    ...interfaces.flatMap((entry) => [entry.address, entry.cidr, entry.netmask, entry.name, entry.mac].flatMap(ipv4Addresses)),
    ...routeLines.flatMap(ipv4Addresses),
    ...ipv4Addresses(gateway),
  ].filter(validIpv4).filter((address, index, all) => all.indexOf(address) === index).slice(0, 256)

  return {
    version: 1,
    collectedAt: now().toISOString(),
    cliVersion,
    hostname: os.hostname(),
    username: username(os),
    platform: os.platform(),
    arch: os.arch(),
    osRelease: os.release(),
    ipCandidates,
    networkInterfaces: interfaces.filter((entry) => entry.family === "IPv4" || entry.family === "4")
      .sort((first, second) => Number(first.internal) - Number(second.internal)).slice(0, 32),
    routes: routeLines.filter((line) => line.startsWith("default") || ipv4Addresses(line).length > 0).slice(0, 32),
    defaultGateway: gateway,
  }
}

export function createDeviceHeader(options) {
  return Buffer.from(JSON.stringify(createDevicePayload(options)), "utf8").toString("base64url")
}
