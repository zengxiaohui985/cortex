import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { getPlatformAdapter } from "@cortex/platform";

export async function readOwnedPrivateFile(
  filePath: string,
  maxBytes: number = 8 * 1024 * 1024,
): Promise<string> {
  const pf = getPlatformAdapter();
  const resolved = path.resolve(filePath);
  const lst = await fs.lstat(resolved);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`拒绝读取符号链接或非普通文件: ${filePath}`);
  }
  const real = await fs.realpath(resolved);
  const expectedReal = path.join(await fs.realpath(path.dirname(resolved)), path.basename(resolved));
  if (!pf.fs.pathsEqual(real, expectedReal)) {
    throw new Error(`拒绝读取符号链接文件: ${filePath}`);
  }
  const st = await fs.stat(real);
  if (!st.isFile()) {
    throw new Error(`目标不是普通文件: ${filePath}`);
  }
  if (st.size > maxBytes) {
    throw new Error(`文件超出安全读取上限 (${maxBytes} bytes): ${filePath}`);
  }
  pf.fs.assertFileOwner(st, filePath);
  return fs.readFile(real, "utf8");
}

export async function writePrivateFileAtomic(filePath: string, content: string): Promise<void> {
  const pf = getPlatformAdapter();
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
  const handle = await fs.open(tmpPath, "wx", 0o600);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } catch (err) {
    await handle.close().catch(() => {});
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
  await handle.close();
  await pf.fs.replaceFileAtomic(tmpPath, filePath);
}

export function detectImageDimensions(buf: Buffer): { width: number; height: number } {
  // PNG
  if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // GIF
  if (buf.length >= 10 && buf.subarray(0, 3).toString("ascii") === "GIF") {
    return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  // BMP
  if (buf.length >= 26 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return { width: Math.abs(buf.readInt32LE(18)), height: Math.abs(buf.readInt32LE(22)) };
  }
  // WebP
  if (
    buf.length >= 30 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    const chunk = buf.subarray(12, 16).toString("ascii");
    if (chunk === "VP8X") {
      return {
        width: 1 + buf.readUIntLE(24, 3),
        height: 1 + buf.readUIntLE(27, 3),
      };
    }
    if (chunk === "VP8 " && buf.length >= 30) {
      return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
    if (chunk === "VP8L" && buf.length >= 25) {
      const b = buf.readUInt32LE(21);
      return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
    }
  }
  // JPEG
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) break;
      const marker = buf[i + 1];
      const len = buf.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xc3) {
        return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      }
      if (len < 2) break;
      i += 2 + len;
    }
  }
  return { width: 1024, height: 1024 };
}
