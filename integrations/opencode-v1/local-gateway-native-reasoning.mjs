import { randomBytes } from "node:crypto";

const marker = "localGatewayPending";
const owner = "local-ai-gateway/native-pending/v1";
const owned = (part) =>
  part?.type === "reasoning" &&
  part.text === "" &&
  part.metadata?.[marker] === owner;
/** Uses OpenCode's existing reasoning-part renderer; never supplies reasoning text. */
export default async function NativeReasoning({ client, directory }) {
  const active = new Map();
  const seen = new Map();
  const transport = client._client;
  if (!transport?.patch || !transport?.delete) return {};
  const remove = (entry) => {
    if (entry.removing) return entry.removing;
    entry.closed = true;
    clearTimeout(entry.timer);
    entry.removing = (async () => {
      try {
        await entry.created;
        await transport.delete({
          url: "/session/{sessionID}/message/{messageID}/part/{partID}",
          path: entry.path,
          query: { directory },
          signal: AbortSignal.timeout(3000),
        });
      } catch {}
      if (active.get(entry.path.messageID) === entry)
        active.delete(entry.path.messageID);
    })();
    return entry.removing;
  };
  const closeSession = (sessionID) => {
    for (const entry of active.values())
      if (entry.path.sessionID === sessionID) void remove(entry);
  };
  return {
    event: async ({ event }) => {
      const p = event.properties ?? {};
      if (event.type === "message.updated") {
        const info = p.info;
        if (
          !info ||
          info.role !== "assistant" ||
          info.providerID !== "local-gateway"
        )
          return;
        const existing = active.get(info.id);
        if (info.error || info.time?.completed !== undefined) {
          if (existing) void remove(existing);
          return;
        }
        if (existing || seen.has(info.id) || active.size >= 256) return;
        while (seen.size >= 512) seen.delete(seen.keys().next().value);
        seen.set(info.id, Date.now());
        const partID =
          "prt_" + Date.now().toString(16) + randomBytes(12).toString("hex");
        const path = { sessionID: info.sessionID, messageID: info.id, partID };
        const entry = {
          path,
          closed: false,
          created: Promise.resolve(),
          timer: null,
        };
        active.set(info.id, entry);
        entry.created = Promise.resolve()
          .then(() =>
            transport.patch({
              url: "/session/{sessionID}/message/{messageID}/part/{partID}",
              path,
              query: { directory },
              headers: { "content-type": "application/json" },
              bodySerializer: JSON.stringify,
              body: {
                id: partID,
                sessionID: info.sessionID,
                messageID: info.id,
                type: "reasoning",
                text: "",
                metadata: { [marker]: owner },
                time: { start: Date.now() },
              },
              signal: AbortSignal.timeout(3000),
            }),
          )
          .catch(() => {});
        entry.timer = setTimeout(() => void remove(entry), 720000);
        entry.timer.unref?.();
      }
      if (event.type === "message.part.updated") {
        const part = p.part;
        const entry = active.get(part?.messageID);
        if (!entry || part.id === entry.path.partID) return;
        if (
          part.type === "tool" ||
          (["text", "reasoning"].includes(part.type) && part.text?.trim())
        )
          void remove(entry);
      }
      if (event.type === "message.part.delta") {
        const entry = active.get(p.messageID);
        if (entry && p.partID !== entry.path.partID && p.delta?.trim())
          void remove(entry);
      }
      if (
        event.type === "session.idle" ||
        event.type === "session.error" ||
        event.type === "session.deleted" ||
        (event.type === "session.status" && p.status?.type === "idle")
      )
        closeSession(p.sessionID ?? p.info?.id);
    },
    "experimental.chat.messages.transform": async (_input, output) => {
      for (const message of output.messages) {
        const stale = message.parts.filter(owned);
        if (!stale.length) continue;
        message.parts = message.parts.filter((part) => !owned(part));
        for (const part of stale) {
          const entry = {
            path: {
              sessionID: part.sessionID,
              messageID: part.messageID,
              partID: part.id,
            },
            created: Promise.resolve(),
          };
          void remove(entry);
        }
      }
    },
    dispose: async () => {
      await Promise.allSettled([...active.values()].map(remove));
    },
  };
}
