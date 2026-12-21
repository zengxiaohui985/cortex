import { SwrCache } from "./swr-cache.ts";

type Loader = () => Promise<any[]>;
export class ModelCatalog {
  private caches = new Map<string, SwrCache<any[]>>();
  private timeoutMs: number;
  constructor(timeoutMs = 15000) { this.timeoutMs = timeoutMs; }

  invalidate(id?: string) {
    if(id) this.caches.delete(id);
    else this.caches.clear();
  }

  async load(loaders: Record<string, Loader>, force = false, only?: string) {
    const keys = Object.keys(loaders).filter(id => !only || id === only);
    const entries = await Promise.all(keys.map(async id => {
      let cache = this.caches.get(id);
      if (!cache) {
        cache = new SwrCache({freshTtlMs:60000, staleTtlMs:300000});
        this.caches.set(id,cache);
      }
      try {
        const models = await cache.get(async () => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const deadline = new Promise<never>((_, reject) => {
              timer=setTimeout(()=>reject(Object.assign(new Error("Catalog timeout"),{code:"catalog_timeout"})),this.timeoutMs);
            });
            return await Promise.race([loaders[id](),deadline]);
          } finally {clearTimeout(timer)}
        }, {force});
        return [id,{models}] as const;
      } catch(error:any) {
        const code = error?.code==="phanthy_unavailable" ? error.reason ?? error.code : error?.code;
        return [id,{models:[],error:typeof code==="string" && /^[a-zA-Z0-9_-]{1,100}$/.test(code) ? code : "backend_unavailable"}] as const;
      }
    }));
    return Object.fromEntries(entries);
  }
}
