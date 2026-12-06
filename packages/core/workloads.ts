import { createHmac } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
const opaque = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/;
const value = (headers: IncomingHttpHeaders, name: string) => {
  const item = headers[name];
  return typeof item === "string" && opaque.test(item) ? item : undefined;
};
/** Only explicit headers control workload; contents/tools/token size never do. */
export function schedulingIdentity(
  headers: IncomingHttpHeaders,
  owner: string,
  requestId: string,
  salt: Buffer,
) {
  const supplied = headers["x-gateway-workload"];
  const known =
    typeof supplied === "string" &&
    ["normal", "title", "summary", "compaction"].includes(supplied);
  const kind = known
    ? (supplied as "normal" | "title" | "summary" | "compaction")
    : "normal";
  const workload =
    kind === "title" || kind === "summary"
      ? ("background" as const)
      : ("interactive" as const);
  const declaredSession = value(headers, "x-gateway-client-session-id");
  const nativeSession = value(headers, "x-session-id");
  const conflict =
    !!declaredSession && !!nativeSession && declaredSession !== nativeSession;
  const session = conflict
    ? undefined
    : (declaredSession ??
      nativeSession ??
      value(headers, "x-session-affinity"));
  const turn = session ? value(headers, "x-gateway-client-turn-id") : undefined;
  const hash = (data: unknown) =>
    createHmac("sha256", salt).update(JSON.stringify(data)).digest("hex");
  return {
    owner: "owner_" + hash(owner),
    conversation: session ? "session_" + hash([owner, session]) : undefined,
    task: "task_" + hash([owner, session ?? requestId, turn ?? null]),
    workload,
    kind,
    source: known
      ? "explicit_header"
      : supplied === undefined
        ? "unmarked"
        : "invalid_header",
    numeric: {
      workload_code: workload === "background" ? 1 : 0,
      workload_source_code: known ? 1 : supplied === undefined ? 0 : 2,
      task_session_linked: session ? 1 : 0,
      task_turn_linked: turn ? 1 : 0,
      task_identity_conflict: conflict ? 1 : 0,
    },
  };
}
