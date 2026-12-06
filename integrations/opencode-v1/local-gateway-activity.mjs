/** UI-only activity: no model text, events, credentials or conversation mutations. */
export function isGatewayWaiting(status, messages, parts) {
  if (!status || !["busy", "retry"].includes(status.type)) return false;
  const last = messages.at(-1);
  if (!last) return false;
  if (last.role === "user") return last.model?.providerID === "local-gateway";
  if (
    last.role !== "assistant" ||
    last.providerID !== "local-gateway" ||
    last.error ||
    last.time?.completed !== undefined
  )
    return false;
  return !parts.some(
    (part) =>
      (["text", "reasoning"].includes(part.type) && !!part.text?.trim()) ||
      part.type === "tool",
  );
}
