import {
  CortexError,
  type EffortGear,
  type EffortMapping,
  type EffortMode,
} from "@cortex/contracts";

const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype", "toString", "valueOf"]);

export function assertSafeEffortFieldPath(fieldPath: string): string[] {
  if (!fieldPath || typeof fieldPath !== "string") {
    throw new CortexError("unsafe_field_path", "思考参数路径不能为空");
  }
  const parts = fieldPath.trim().split(".");
  for (const part of parts) {
    if (!part || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(part) || RESERVED_KEYS.has(part)) {
      throw new CortexError("unsafe_field_path", `非法的思考参数字段路径: ${fieldPath}`);
    }
  }
  return parts;
}

export function setBySafePath(
  target: Record<string, unknown>,
  fieldPath: string,
  value: unknown,
): void {
  const parts = assertSafeEffortFieldPath(fieldPath);
  let cursor: Record<string, unknown> = target;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const key = parts[i];
    const next = cursor[key];
    if (!next || typeof next !== "object" || Array.isArray(next)) {
      const fresh: Record<string, unknown> = Object.create(null);
      cursor[key] = fresh;
      cursor = fresh;
    } else {
      cursor = next as Record<string, unknown>;
    }
  }
  cursor[parts[parts.length - 1]] = value;
}

export function normalizeEffortInput(raw: unknown): {
  effort?: EffortGear;
  thinkingDisabled: boolean;
} {
  if (raw === undefined || raw === null || raw === "") {
    return { thinkingDisabled: false };
  }
  if (typeof raw === "string") {
    const s = raw.trim().toLowerCase();
    if (s === "default" || s === "默认") {
      return { thinkingDisabled: false };
    }
    if (s === "none" || s === "off" || s === "disabled" || s === "关闭") {
      return { thinkingDisabled: true };
    }
    if (s === "minimal" || s === "light" || s === "low") {
      return { effort: "low", thinkingDisabled: false };
    }
    if (s === "medium" || s === "med" || s === "standard") {
      return { effort: "medium", thinkingDisabled: false };
    }
    if (s === "high") {
      return { effort: "high", thinkingDisabled: false };
    }
    if (s === "xhigh" || s === "extra_high" || s === "max" || s === "ultra") {
      return { effort: "max", thinkingDisabled: false };
    }
    throw new CortexError("invalid_effort", `不支持的思考强度值: ${raw}`);
  }
  if (typeof raw === "number" && Number.isFinite(raw)) {
    if (raw <= 0) return { thinkingDisabled: true };
    if (raw <= 4096) return { effort: "low", thinkingDisabled: false };
    if (raw <= 12288) return { effort: "medium", thinkingDisabled: false };
    if (raw <= 24576) return { effort: "high", thinkingDisabled: false };
    return { effort: "max", thinkingDisabled: false };
  }
  throw new CortexError("invalid_effort", `无效的思考强度参数类型: ${typeof raw}`);
}

export function autoMapCellsFromWords(words: string[], effortMode: EffortMode): EffortMapping {
  if (effortMode === "fixed") {
    return {
      low: { value: null, exact: false },
      medium: { value: null, exact: false },
      high: { value: "fixed", exact: false },
      max: { value: null, exact: false },
      off: { value: null, exact: false },
    };
  }
  if (effortMode === "none" || words.length === 0) {
    return {
      low: { value: null, exact: false },
      medium: { value: null, exact: false },
      high: { value: null, exact: false },
      max: { value: null, exact: false },
      off: { value: null, exact: true },
    };
  }
  const has = (w: string) => words.includes(w);
  const pickExact = (...cands: string[]) => {
    for (const c of cands) {
      if (has(c)) return { value: c, exact: true };
    }
    return null;
  };
  const nonOff = words.filter((w) => w !== "none" && w !== "off");
  const lowest = nonOff[0] ?? null;
  const highest = nonOff[nonOff.length - 1] ?? null;

  return {
    low: pickExact("low", "light", "minimal") ?? (lowest ? { value: lowest, exact: false } : { value: null, exact: false }),
    medium:
      pickExact("medium") ??
      (has("high") ? { value: "high", exact: false } : lowest ? { value: lowest, exact: false } : { value: null, exact: false }),
    high: pickExact("high") ?? (highest ? { value: highest, exact: false } : { value: null, exact: false }),
    max: pickExact("max", "xhigh", "extra_high") ?? (highest ? { value: highest, exact: false } : { value: null, exact: false }),
    off: pickExact("none", "off") ?? { value: null, exact: false },
  };
}
