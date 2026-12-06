/** OpenCode V1 local plugin. Copy to the Windows project's .opencode/plugins/. */
export default async function LocalGateway() {
  return {
    config: async (config: any) => {
      const provider = config.provider?.['local-gateway'];
      if (!provider) return;
      provider.options ??= {};
      const fetchOriginal = provider.options.fetch ?? globalThis.fetch;
      provider.options.fetch = async (input: any, init?: any) => {
        let request = new Request(input, init);
        if (request.method === 'POST' && new URL(request.url).pathname.endsWith('/chat/completions')) {
          const value = await request.clone().json();
          const removed: string[] = [];
          for (const name of ['max_tokens','max_completion_tokens','temperature','top_p','top_k','frequency_penalty','presence_penalty','seed','stop']) {
            if (Object.hasOwn(value, name)) { delete value[name]; removed.push(name); }
          }
          const headers = new Headers(request.headers);
          headers.delete('content-length');
          if (removed.length) headers.set('x-local-gateway-disabled-options', removed.join(','));
          request = new Request(request, { headers, body: JSON.stringify(value) });
        }
        return fetchOriginal(request);
      };
    },
    'chat.params': async (input: any, output: any) => {
      if (input.model?.providerID !== 'local-gateway') return;
      output.temperature = undefined;
      output.topP = undefined;
      output.topK = undefined;
      output.maxOutputTokens = undefined;
    }
  };
}
