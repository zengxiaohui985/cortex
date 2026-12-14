import { isAbsolute, join } from "node:path";
const windows = process.platform === "win32";
export function command(path) {
  if (!isAbsolute(path) || !/[\\/]phanthy-codeo(?:\.exe|\.cmd)?$/i.test(path))
    throw Error("Expected absolute phanthy-codeo path");
  if (windows && /\.cmd$/i.test(path)) {
    if (/[%"!^&|<>\r\n]/.test(path)) throw Error("Unsupported cmd path");
    return [
      join(process.env.SystemRoot, "System32", "cmd.exe"),
      ["/d", "/s", "/c", '""' + path + '" acp --pure"'],
      true,
    ];
  }
  return [path, ["acp", "--pure"], false];
}
