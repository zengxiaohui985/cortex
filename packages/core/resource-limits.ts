/** Local memory/transport protection, NOT vendor model or API limits. */
const MiB = 1024 * 1024;
export function readResourceLimits(env: Record<string, string | undefined>) {
  const size = (key: string, fallback: number) => {
    const value = env[key] === undefined ? fallback : Number(env[key]);
    if (!Number.isSafeInteger(value) || value < 1 || value > 256)
      throw new Error(`${key} must be a whole number from 1 to 256 MiB`);
    return value * MiB;
  };
  return {
    requestBytes: size("GATEWAY_REQUEST_LIMIT_MIB", 16),
    upstreamBytes: size("GATEWAY_UPSTREAM_LIMIT_MIB", 64),
    outputBytes: size("GATEWAY_OUTPUT_LIMIT_MIB", 64),
    summaryBytes: size("GATEWAY_SUMMARY_LIMIT_MIB", 64),
    streamQueueBytes: size("GATEWAY_STREAM_QUEUE_LIMIT_MIB", 64),
  };
}
export const resourceLimits = Object.freeze(readResourceLimits(process.env));
export const resourcePolicy = {
  source: "proxy_resource_protection",
  vendorLimitVerified: false,
  unit: "bytes",
  limits: resourceLimits,
  note: "Local memory/transport bounds; model windows come from modelLimits. Public API limits are not desktop RPC guarantees.",
};
