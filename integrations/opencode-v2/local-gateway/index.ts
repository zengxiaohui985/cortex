/** OpenCode V2 example. Not installed into the user's OpenCode configuration. */
const unsupportedSettings = [
  "max_tokens",
  "max_completion_tokens",
  "temperature",
  "top_p",
  "top_k",
  "frequency_penalty",
  "presence_penalty",
  "seed",
  "stop",
];
export async function gatewayRequest(request: Request): Promise<Request> {
  if (!new URL(request.url).pathname.endsWith("/chat/completions"))
    return request;
  const value = await request.clone().json();
  const removed: string[] = [];
  for (const field of unsupportedSettings)
    if (Object.hasOwn(value, field)) {
      delete value[field];
      removed.push(field);
    }
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  if (removed.length)
    headers.set("x-local-gateway-disabled-options", removed.join(","));
  return new Request(request, { headers, body: JSON.stringify(value) });
}
export default {
  id: "local-gateway-compat",
  async setup(ctx: any) {
    await ctx.session.hook(
      "http.request",
      async (event: any) => {
        event.request = await gatewayRequest(event.request);
      },
      { providerID: "local-gateway" },
    );
    // A timeout may mean the backend accepted the previous request. Do not replay it.
    await ctx.session.hook(
      "retry",
      (event: any) => {
        event.decision = { retry: false };
      },
      { providerID: "local-gateway" },
    );
  },
};
