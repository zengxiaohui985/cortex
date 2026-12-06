import {
  randomBytes,
  randomUUID,
  timingSafeEqual,
  createHash,
} from "node:crypto";
import { readFile, writeFile, rename, unlink } from "node:fs/promises";
import { BackendError } from "../backend-adapters/error.ts";
export class InferenceKeys {
  #value: string;
  envPath?: string;
  revision = 1;
  busy = false;
  constructor(value: string, envPath?: string) {
    this.#value = value;
    this.envPath = envPath;
  }
  matches(authorization: string | undefined) {
    const given = Buffer.from(authorization ?? ""),
      expected = Buffer.from(`Bearer ${this.#value}`);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }
  owner() {
    return createHash("sha256")
      .update(JSON.stringify(this.#value))
      .digest("hex");
  }
  metadata() {
    return {
      preview: "•••••••• " + this.#value.slice(-4),
      revision: this.revision,
      storage: this.envPath ? ".env" : "memory",
    };
  }
  reveal() {
    return this.#value;
  }
  async rotate(revision: number) {
    if (this.busy || revision !== this.revision)
      throw new BackendError("key_conflict", "调用密钥已变更，请刷新后重试");
    this.busy = true;
    try {
      const next = randomBytes(32).toString("hex");
      if (this.envPath) {
        const content = await readFile(this.envPath, "utf8");
        const entries = content.split(/\r?\n/);
        const positions = entries.flatMap((line, index) =>
          line.startsWith("GATEWAY_API_KEY=") ? [index] : [],
        );
        if (positions.length !== 1)
          throw new BackendError(
            "invalid_config",
            ".env 必须包含唯一的 GATEWAY_API_KEY；现有密钥未变更",
          );
        entries[positions[0]] = "GATEWAY_API_KEY=" + next;
        const temp = this.envPath + "." + randomUUID() + ".tmp";
        try {
          await writeFile(temp, entries.join("\n"), {
            mode: 0o600,
            flag: "wx",
          });
          await rename(temp, this.envPath);
        } finally {
          await unlink(temp).catch(() => {});
        }
      }
      this.#value = next;
      this.revision++;
      return this.metadata();
    } finally {
      this.busy = false;
    }
  }
}
