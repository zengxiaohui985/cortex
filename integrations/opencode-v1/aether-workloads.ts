const ownedHeaders = new Set([
  "x-gateway-workload",
  "x-gateway-client-session-id",
  "x-gateway-client-turn-id",
]);
const workloadKinds = new Set(["title", "summary", "compaction"]);
const validID = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 128 &&
  /^[A-Za-z0-9]/.test(value) &&
  !/[^A-Za-z0-9_.:/-]/.test(value);

/** V1 execution metadata only; the gateway decides scheduling priority. */
export default async function AetherWorkloads() {
  return {
    "chat.headers": async (input: HeaderInput, output: HeaderOutput) => {
      if (input.model?.providerID !== "local-gateway") return;
      const headers = output.headers;
      for (const name of Object.keys(headers)) {
        if (ownedHeaders.has(name.toLowerCase())) delete headers[name];
      }
      headers["x-gateway-workload"] =
        typeof input.agent === "string" && workloadKinds.has(input.agent)
          ? input.agent
          : "normal";
      if (validID(input.sessionID))
        headers["x-gateway-client-session-id"] = input.sessionID;
      if (validID(input.message?.id))
        headers["x-gateway-client-turn-id"] = input.message.id;
    },
  };
}
type HeaderInput = {
  model?: { providerID?: unknown };
  agent?: unknown;
  sessionID?: unknown;
  message?: { id?: unknown };
};
type HeaderOutput = { headers: Record<string, string> };
