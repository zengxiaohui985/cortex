import assert from "node:assert/strict";

export interface PropertyRng {
  next(): number;
  int(min: number, maxInclusive: number): number;
  bool(probTrue?: number): boolean;
  pick<T>(items: readonly T[]): T;
  string(opts?: {
    minLen?: number;
    maxLen?: number;
    alphabet?: string;
  }): string;
  subset<T>(items: readonly T[]): T[];
}

const DEFAULT_ALPHABET =
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 _-./:\"\\'\n\t@#<>{}[]()";

/** Deterministic Mulberry32 PRNG for reproducible property-based tests (zero dependencies). */
export function createRng(seed: number): PropertyRng {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min: number, maxInclusive: number): number => {
    if (maxInclusive <= min) return min;
    return min + Math.floor(next() * (maxInclusive - min + 1));
  };
  const bool = (probTrue = 0.5): boolean => next() < probTrue;
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)];
  const string = (opts?: { minLen?: number; maxLen?: number; alphabet?: string }): string => {
    const alphabet = opts?.alphabet ?? DEFAULT_ALPHABET;
    const len = int(opts?.minLen ?? 0, opts?.maxLen ?? 32);
    let out = "";
    for (let i = 0; i < len; i += 1) {
      out += alphabet[int(0, alphabet.length - 1)];
    }
    return out;
  };
  const subset = <T>(items: readonly T[]): T[] => items.filter(() => bool());
  return { next, int, bool, pick, string, subset };
}

/**
 * Runs a deterministic property check across `runs` trials; wraps failures with seed and iteration
 * so any discovered counterexample can be replayed deterministically.
 */
export async function assertProperty(
  name: string,
  opts: { seed?: number; runs?: number },
  fn: (rng: PropertyRng, iter: number) => void | Promise<void>,
): Promise<void> {
  const seed = opts.seed ?? 0x20270102;
  const runs = opts.runs ?? 120;
  const rng = createRng(seed);
  for (let i = 0; i < runs; i += 1) {
    try {
      await fn(rng, i);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      assert.fail(`Property "${name}" failed at iteration ${i} (seed=0x${seed.toString(16)}): ${msg}`);
    }
  }
}
