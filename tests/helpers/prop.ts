/**
 * Zero-dependency deterministic property-based & state-machine testing helper
 * with automatic counterexample shrinking.
 */

export class Rng {
  private state: number;
  constructor(seed = 0x5f3759df) {
    this.state = seed >>> 0 || 1;
  }
  next(): number {
    // xorshift32
    let x = this.state;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.state = x >>> 0;
    return this.state / 0x100000000;
  }
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }
  bool(prob = 0.5): boolean {
    return this.next() < prob;
  }
  pick<T>(items: readonly T[]): T {
    return items[this.int(0, items.length - 1)];
  }
  string(alphabet: string, minLen = 0, maxLen = 32): string {
    const chars = Array.from(alphabet);
    const len = this.int(minLen, maxLen);
    let out = "";
    for (let i = 0; i < len; i++) out += chars[this.int(0, chars.length - 1)];
    return out;
  }
  chunkString(input: string, maxChunks = 12): string[] {
    if (!input) return [""];
    const cuts = new Set<number>([0, input.length]);
    const n = this.int(1, Math.min(maxChunks, input.length));
    for (let i = 1; i < n; i++) cuts.add(this.int(1, input.length - 1));
    const sorted = [...cuts].sort((a, b) => a - b);
    const chunks: string[] = [];
    for (let i = 0; i < sorted.length - 1; i++) {
      chunks.push(input.slice(sorted[i], sorted[i + 1]));
    }
    return chunks;
  }
  chunkBytes(input: Uint8Array, maxChunks = 16): Uint8Array[] {
    if (!input.length) return [new Uint8Array(0)];
    const cuts = new Set<number>([0, input.length]);
    const n = this.int(1, Math.min(maxChunks, input.length));
    for (let i = 1; i < n; i++) cuts.add(this.int(1, input.length - 1));
    const sorted = [...cuts].sort((a, b) => a - b);
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < sorted.length - 1; i++) {
      chunks.push(input.subarray(sorted[i], sorted[i + 1]));
    }
    return chunks;
  }
}

export type PropOptions = {
  runs?: number;
  seed?: number;
};

export async function forAll<T>(
  gen: (rng: Rng) => T,
  prop: (value: T) => void | Promise<void>,
  options: PropOptions & { shrink?: (value: T) => T[] } = {},
): Promise<void> {
  const runs = options.runs ?? 200;
  const seed = options.seed ?? 20261206;
  const rng = new Rng(seed);
  for (let i = 0; i < runs; i++) {
    const sample = gen(rng);
    try {
      await prop(sample);
    } catch (err: any) {
      let minimal = sample;
      let lastErr = err;
      if (options.shrink) {
        let improved = true;
        for (let depth = 0; improved && depth < 32; depth++) {
          improved = false;
          for (const candidate of options.shrink(minimal)) {
            try {
              await prop(candidate);
            } catch (e: any) {
              minimal = candidate;
              lastErr = e;
              improved = true;
              break;
            }
          }
        }
      }
      const msg =
        `Property failed on run ${i + 1}/${runs} (seed=${seed}) with counterexample: ` +
        JSON.stringify(minimal) +
        `\nOriginal error: ${lastErr?.message || lastErr}`;
      throw new Error(msg, { cause: lastErr });
    }
  }
}

export function shrinkArray<T>(arr: T[]): T[][] {
  const out: T[][] = [];
  if (arr.length <= 1) return out;
  out.push(arr.slice(0, Math.floor(arr.length / 2)));
  out.push(arr.slice(Math.floor(arr.length / 2)));
  for (let i = 0; i < arr.length; i++) {
    out.push([...arr.slice(0, i), ...arr.slice(i + 1)]);
  }
  return out;
}
