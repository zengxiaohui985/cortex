import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHmac } from "node:crypto";
import { basename, isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  checkinDay,
  type CheckinContext,
  type CheckinSnapshot,
} from "../core/checkin.ts";
import { locateClients } from "../core/locator.ts";

const exec = promisify(execFile);
// Only return a reward amount from the application's daily reward card.
// Never return window contents or infer a reward from a wallet delta.
const mac = String.raw`
ObjC.import('AppKit')
ObjC.import('ApplicationServices')
function run(argv) {
 const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier('com.phanthy.work.desktop')
 if(Number(apps.count)===0) return 'closed'
 if(Number(apps.count)!==1) return 'unknown'
 const app=apps.objectAtIndex(0)
 if(ObjC.unwrap(app.bundleURL.path)!==argv[0])return 'unknown'
 if(Number(app.launchDate.timeIntervalSince1970)*1000 < Number(argv[1]))return 'stale'
 if(!$.AXIsProcessTrusted())return 'unreadable'
 const p=Application('System Events').applicationProcesses.whose({unixId:app.processIdentifier})()[0]
 for(const w of p.windows()){
   const elements=w.entireContents()
   const attr=(el,k)=>{try{return el.attributes.byName(k).value()}catch{return null}}
   if(elements.some(el=>el.role()==='AXHeading' && ['每日活动','Daily activity'].includes(attr(el,'AXTitle')||attr(el,'AXValue')||attr(el,'AXDescription')))){
     const texts=elements.filter(el=>el.role()==='AXStaticText').map(el=>attr(el,'AXValue'))
     for(let i=0;i<texts.length-3;i++){
       if(['今天|今日已到账|今日积分','Today|Granted today|Today’s points'].includes(texts.slice(i,i+3).join('|')) && /^[1-9][0-9,]*$/.test(texts[i+3]))return texts[i+3].replace(/,/g,'')
     }
   }
   for(const el of elements){
     if(el.role()!=='AXGroup'||!['积分已到账','Points added'].includes(attr(el,"AXDescription")||attr(el,"AXTitle")))continue
     const labels=el.entireContents().filter(x=>x.role()==='AXStaticText').map(x=>x.value())
     if(!labels.some(x=>/^(开工奖励 · 连续 \d+ 天|Start reward · \d+-day streak)$/.test(x)))continue
     for(const text of labels){
       const m=/^(?:今日已领 ([\d,]+) 积分|([\d,]+) points received today)$/.exec(text)
       if(m)return String(m[1]||m[2]).replace(/,/g,'')
     }
   }
 }
 return 'waiting'
}`;
const windows = String.raw`
$ErrorActionPreference='Stop'
$p=@(Get-Process -Name PhanthyWork -ErrorAction SilentlyContinue)
if(!$p.Count){'closed';exit}
$p=@($p|Where-Object {$_.MainWindowHandle -ne 0})
if($p.Count -ne 1 -or $p[0].Path -ne $env:CORTEX_APP_PATH){'unknown';exit}
if(([DateTimeOffset]$p[0].StartTime).ToUnixTimeMilliseconds() -lt [long]$env:CORTEX_DAY_START){'stale';exit}
Add-Type -AssemblyName UIAutomationClient
$root=[System.Windows.Automation.AutomationElement]::FromHandle($p[0].MainWindowHandle)
$scope=[System.Windows.Automation.TreeScope]::Descendants
foreach($title in '积分已到账','Points added'){
 $cond=[System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty,$title)
 $card=$root.FindFirst($scope,$cond)
 if(!$card -or $card.Current.ControlType -ne [System.Windows.Automation.ControlType]::Group){continue}
 $labels=@($card.FindAll($scope,[System.Windows.Automation.Condition]::TrueCondition)|ForEach-Object {$_.Current.Name})
 if(!($labels -match '^(开工奖励 · 连续 \d+ 天|Start reward · \d+-day streak)$')){continue}
 foreach($label in $labels){
   if($label -match '^(今日已领 ([\d,]+) 积分|([\d,]+) points received today)$'){($Matches[2]+$Matches[3]).Replace(',','');exit}
 }
}
$headings=[System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty,'每日活动')
$english=[System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty,'Daily activity')
if($root.FindFirst($scope,$headings) -or $root.FindFirst($scope,$english)){
 $texts=[System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty,[System.Windows.Automation.ControlType]::Text)
 $labels=@($root.FindAll($scope,$texts)|ForEach-Object {$_.Current.Name})
 for($i=0;$i -lt $labels.Count-3;$i++){
  if((($labels[$i..($i+2)] -join '|') -in '今天|今日已到账|今日积分','Today|Granted today|Today’s points') -and $labels[$i+3] -match '^[1-9][0-9,]*$'){$labels[$i+3].Replace(',','');exit}
 }
}
'waiting'`;
const dayStart = () => String(Date.parse(checkinDay() + "T00:00:00+08:00"));
const win = process.platform === "win32";
const system = join(
  process.env.SystemRoot || "C:\\Windows",
  "System32",
  "WindowsPowerShell",
  "v1.0",
  "powershell.exe",
);
const ps = (script: string, path: string, signal: AbortSignal) =>
  exec(
    system,
    [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ],
    {
      env: {
        SystemRoot: process.env.SystemRoot,
        PATH: process.env.PATH,
        TEMP: process.env.TEMP,
        USERPROFILE: process.env.USERPROFILE,
        CORTEX_APP_PATH: path,
        CORTEX_DAY_START: dayStart(),
      },
      windowsHide: true,
      signal,
      timeout: 5500,
    },
  );
const native = {
  path: () =>
    locateClients().find((x) => x.id === "phanthy-client" && x.found)?.path,
  async observe(path: string, signal: AbortSignal) {
    const r = win
      ? await ps(windows, path, signal)
      : await exec(
          "/usr/bin/osascript",
          ["-l", "JavaScript", "-e", mac, path, dayStart()],
          { signal, timeout: 5500 },
        );
    return r.stdout.trim();
  },
  async start(path: string, signal: AbortSignal) {
    if (win)
      await ps(
        "$ErrorActionPreference='Stop'; Start-Process -FilePath $env:CORTEX_APP_PATH -WindowStyle Minimized",
        path,
        signal,
      );
    else
      await exec("/usr/bin/open", ["-g", "-j", path], {
        signal,
        timeout: 8000,
      });
  },
  wait: (signal: AbortSignal) => sleep(2500, undefined, { signal }),
};
export async function phanthyCheckin(
  action: string,
  ctx: CheckinContext,
  io = native,
): Promise<CheckinSnapshot> {
  const path = io.path();
  const day = checkinDay();
  const account = createHmac("sha256", ctx.salt)
    .update("phanthy-local-desktop")
    .digest("hex");
  const snapshot = (
    status: CheckinSnapshot["status"],
    failureCode?: string,
    earnedPoints?: number,
  ): CheckinSnapshot => ({
    day,
    account,
    activity: "desktop",
    expectedPoints: null,
    status,
    failureCode,
    earnedPoints,
  });
  if (
    !path ||
    !isAbsolute(path) ||
    !/^PhanthyWork\.(app|exe)$/i.test(basename(path))
  )
    return snapshot("unavailable", "desktop_missing");
  if (ctx.expectedDay && ctx.expectedDay !== day) throw Error("day_changed");
  const read = async () => {
    ctx.signal.throwIfAborted();
    const state = await io.observe(path, ctx.signal);
    if (day !== checkinDay()) throw Error("day_changed");
    return state;
  };
  let state = await read();
  if (action === "claim" && state === "closed") {
    ctx.signal.throwIfAborted();
    await io.start(path, ctx.signal);
  }
  for (let n = 0; n <= 6; n++) {
    if (/^[1-9]\d{0,7}$/.test(state))
      return snapshot("claimed", undefined, Number(state));
    if (state === "stale") return snapshot("unavailable", "desktop_stale");
    if (state === "unreadable" || state === "unknown")
      return snapshot("unavailable", "desktop_unreadable");
    if (action !== "claim")
      return state === "closed"
        ? snapshot("available")
        : snapshot("unavailable", "desktop_waiting");
    if (n === 6) break;
    await io.wait(ctx.signal);
    state = await read();
  }
  return snapshot("failed", "desktop_waiting");
}
