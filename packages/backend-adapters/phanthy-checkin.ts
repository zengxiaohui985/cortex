import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { basename, isAbsolute, join } from "node:path";
import {
  checkinDay,
  type CheckinContext,
  type CheckinSnapshot,
} from "../core/checkin.ts";
import { locateClients } from "../core/locator.ts";

// Keep the process handle in the launcher. Never look up a process by name to quit it.
const mac = String.raw`
ObjC.import('AppKit')
function run(argv) {
 const id='com.phanthy.work.desktop'
 const url=$.NSURL.fileURLWithPath(argv[0])
 if (ObjC.unwrap($.NSBundle.bundleWithURL(url).bundleIdentifier)!==id)throw Error('bundle')
 if (Number($.NSRunningApplication.runningApplicationsWithBundleIdentifier(id).count)>0)return 'desktop_running'
 if (argv[1]!=='claim')return 'available'
 const before=Date.now()
 const app=$.NSWorkspace.sharedWorkspace.launchApplicationAtURLOptionsConfigurationError(
   url,$.NSWorkspaceLaunchWithoutActivation | $.NSWorkspaceLaunchAndHide,$.NSDictionary.dictionary,Ref())
 if(!app || !Number(app.processIdentifier))throw Error('launch')
 const started=Number(app.launchDate.timeIntervalSince1970)*1000
 if(!(started>=before) || ObjC.unwrap(app.bundleURL.path)!==argv[0])return 'desktop_running'
 $.NSFileHandle.fileHandleWithStandardOutput.writeData($('desktop_started\n').dataUsingEncoding($.NSUTF8StringEncoding))
 delay(60)
 if(!app.terminated)app.terminate
}`;
const windows = String.raw`
$ErrorActionPreference='Stop'
if(Get-Process -Name PhanthyWork -ErrorAction SilentlyContinue){'desktop_running';exit}
if($env:CORTEX_ACTION -ne 'claim'){'available';exit}
$app=Start-Process -FilePath $env:CORTEX_APP_PATH -WindowStyle Minimized -PassThru
if($app.HasExited -or $app.Path -ne $env:CORTEX_APP_PATH){throw 'launch'}
[Console]::WriteLine('desktop_started')
[Console]::Out.Flush()
if(!$app.WaitForExit(60000)){
 $app.Refresh()
 if(!$app.HasExited){[void]$app.CloseMainWindow()}
}
`;
type Outcome = "available" | "desktop_started" | "desktop_running";
function runDesktop(path: string, action: string): Promise<Outcome> {
  const win = process.platform === "win32";
  const system = join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  return new Promise((resolve, reject) => {
    const child = spawn(
      win ? system : "/usr/bin/osascript",
      win
        ? [
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
            Buffer.from(windows, "utf16le").toString("base64"),
          ]
        : ["-l", "JavaScript", "-e", mac, path, action],
      {
        detached: true,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
        env: {
          SystemRoot: process.env.SystemRoot,
          PATH: process.env.PATH,
          TEMP: process.env.TEMP,
          USERPROFILE: process.env.USERPROFILE,
          HOME: process.env.HOME,
          TMPDIR: process.env.TMPDIR,
          CORTEX_APP_PATH: path,
          CORTEX_ACTION: action,
        },
      },
    );
    let output = "",
      done = false;
    function finish() {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdout?.destroy();
      child.unref();
      const result = output.trim();
      if (
        result === "available" ||
        result === "desktop_running" ||
        result === "desktop_started"
      )
        resolve(result);
      else reject(Error("desktop_launch_failed"));
    }
    const timer = setTimeout(finish, 15000);
    child.on("error", finish);
    child.stdout!.on("data", (chunk) => {
      output += chunk;
      if (output.includes("\n")) finish();
    });
    child.once("close", finish);
  });
}
let launching: Promise<Outcome> | undefined;
const native = {
  path: () =>
    locateClients().find((x) => x.id === "phanthy-client" && x.found)?.path,
  run(path: string, action: string) {
    if (action !== "claim") return runDesktop(path, action);
    return (launching ??= runDesktop(path, action).finally(() => {
      launching = undefined;
    }));
  },
};
export async function ensurePhanthyDesktop() {
  const path = native.path();
  if (
    !path ||
    !isAbsolute(path) ||
    !/^PhanthyWork\.(app|exe)$/i.test(basename(path))
  )
    throw Error("desktop_missing");
  return native.run(path, "claim");
}
export async function phanthyCheckin(
  action: string,
  ctx: CheckinContext,
  io = native,
): Promise<CheckinSnapshot> {
  ctx.signal.throwIfAborted();
  const day = checkinDay();
  if (ctx.expectedDay && ctx.expectedDay !== day) throw Error("day_changed");
  const path = io.path();
  const ok =
    path &&
    isAbsolute(path) &&
    /^PhanthyWork\.(app|exe)$/i.test(basename(path));
  return {
    day,
    account: createHmac("sha256", ctx.salt)
      .update("phanthy-local-desktop")
      .digest("hex"),
    activity: "desktop",
    expectedPoints: null,
    ...(ok
      ? { status: await io.run(path, action) }
      : { status: "unavailable", failureCode: "desktop_missing" }),
  };
}
