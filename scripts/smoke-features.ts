import { randomBytes, randomInt } from "node:crypto";
import { deflateSync } from "node:zlib";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createGateway } from "../apps/gateway/main.ts";
const colors: any = {
  red: [255, 0, 0],
  green: [0, 255, 0],
  blue: [0, 0, 255],
  yellow: [255, 255, 0],
};
const names = Object.keys(colors);
const left = names[randomInt(names.length)];
const right = names.filter((n) => n !== left)[randomInt(3)];
function crc(bytes: Buffer) {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value ^= byte;
    for (let i = 0; i < 8; i++)
      value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  }
  return (value ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer) {
  const name = Buffer.from(type),
    size = Buffer.alloc(4),
    checksum = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  checksum.writeUInt32BE(crc(Buffer.concat([name, data])));
  return Buffer.concat([size, name, data, checksum]);
}
const header = Buffer.alloc(13);
header.writeUInt32BE(512);
header.writeUInt32BE(256, 4);
header[8] = 8;
header[9] = 2;
const pixels = Buffer.alloc((1 + 512 * 3) * 256);
for (let y = 0; y < 256; y++)
  for (let x = 0; x < 512; x++)
    for (let c = 0; c < 3; c++)
      pixels[y * (1 + 512 * 3) + 1 + x * 3 + c] =
        colors[x < 256 ? left : right][c];
const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk("IHDR", header),
  chunk("IDAT", deflateSync(pixels)),
  chunk("IEND", Buffer.alloc(0)),
]);
const dataUrl = "data:image/png;base64," + png.toString("base64");
const aliases: any = {
  "deepseek-4.1-flash": {
    enabled: true,
    adapter: "codex-client",
    model: "gpt-6.1-sol",
    capabilities: { images: true, tools: true },
  },
  "DeepSeek-V4-Pro": {
    enabled: true,
    adapter: "antigravity-client",
    model: "gemini-4-neon-high",
    capabilities: { images: true, tools: true, reasoning: true },
  },
};
const key = randomBytes(32).toString("hex");
const server = createGateway(
  { port: 18870, experimentalToolProtocol: true, aliases },
  key,
);
server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address() as any;
const results: any[] = [];
async function call(model: string, value: any) {
  const response = await fetch(
    `http://127.0.0.1:${address.port}/v1/chat/completions`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ model, ...value }),
      signal: AbortSignal.timeout(180000),
    },
  );
  const body = await response.json();
  if (response.status !== 200)
    throw new Error(`HTTP ${response.status}: ${body.error?.code}`);
  if (body.model !== model) throw new Error("Alias mismatch");
  return body.choices[0].message;
}
try {
  for (const model of Object.keys(aliases).filter(
    (name) =>
      !process.env.GATEWAY_SMOKE_BACKEND ||
      aliases[name].adapter === process.env.GATEWAY_SMOKE_BACKEND,
  )) {
    for (const scenario of ["image", "tools", "image-tools"].filter(
      (s) =>
        (s !== "image" || aliases[model].capabilities.images) &&
        (!process.env.GATEWAY_SMOKE_SCENARIO ||
          process.env.GATEWAY_SMOKE_SCENARIO === s),
    ))
      try {
        if (scenario === "image") {
          const answer = await call(model, {
            messages: [
              {
                role: "user",
                content: [
                  {
                    type: "text",
                    text: "Name the color of the LEFT half and then the RIGHT half. Reply with exactly two English color words, no extra text.",
                  },
                  { type: "image_url", image_url: { url: dataUrl } },
                ],
              },
            ],
          });
          const recognized =
            (answer.content ?? "")
              .toLowerCase()
              .match(/red|green|blue|yellow/g) ?? [];
          const passed = recognized.join(" ") === left + " " + right;
          results.push({
            model,
            scenario,
            passed,
            expected: left + " " + right,
            actual: answer.content,
          });
        } else {
          const tool = {
            type: "function",
            function: {
              name: "gateway_nonce",
              description:
                "Return an unpredictable value from the caller; no arguments.",
              parameters: {
                type: "object",
                properties: {},
                additionalProperties: false,
              },
            },
          };
          const messages: any[] = [
            {
              role: "user",
              content:
                scenario === "image-tools"
                  ? [
                      {
                        type: "text",
                        text: "Call gateway_nonce exactly once to obtain the value. Then answer with the LEFT color and RIGHT color of the attached image followed by the exact returned value. Never invent the value.",
                      },
                      { type: "image_url", image_url: { url: dataUrl } },
                    ]
                  : "Call gateway_nonce exactly once to obtain the value, then answer with only that value. Never invent a value.",
            },
          ];
          const first = await call(model, {
            messages,
            tools: [tool],
            tool_choice: "required",
            parallel_tool_calls: false,
          });
          if (
            first.tool_calls?.length !== 1 ||
            first.tool_calls[0].function.name !== "gateway_nonce"
          )
            throw new Error("Missing requested client tool");
          const nonce = randomBytes(12).toString("hex");
          messages.push(first, {
            role: "tool",
            tool_call_id: first.tool_calls[0].id,
            content: nonce,
          });
          const second = await call(model, { messages, tools: [tool] });
          const passed =
            (scenario === "image-tools"
              ? second.content?.includes(nonce) &&
                (
                  (second.content ?? "")
                    .toLowerCase()
                    .match(/red|green|blue|yellow/g) ?? []
                ).join(" ") ===
                  left + " " + right
              : second.content?.trim() === nonce) && !second.tool_calls?.length;
          results.push({
            model,
            scenario,
            passed,
            toolCallReturnedToClient: true,
            actualResultUsed: passed,
          });
        }
      } catch (error: any) {
        results.push({ model, scenario, passed: false, error: error.message });
      }
    console.log(JSON.stringify(results.filter((r) => r.model === model)));
  }
} finally {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
const report = {
  date: "2026-11-27",
  scope: "local gateway HTTP; OpenCode not tested",
  results,
  passed: results.every((r) => r.passed),
};
if (process.env.GATEWAY_SMOKE_REPORT)
  await writeFile(
    process.env.GATEWAY_SMOKE_REPORT,
    JSON.stringify(report, null, 2) + "\n",
  );
if (!report.passed) process.exitCode = 1;
