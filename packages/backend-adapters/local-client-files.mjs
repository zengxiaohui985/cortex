import {open,realpath} from 'node:fs/promises';
import {win32,normalize} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
export function localClientEnvironment(extra={},source=process.env) {
 const allowed=['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','SystemRoot','SYSTEMROOT','WINDIR','PATH','Path','TEMP','TMP','TMPDIR','LANG','LC_ALL'];
 return {...Object.fromEntries(allowed.filter(k=>source[k]!==undefined).map(k=>[k,source[k]])),...extra};
}
export async function windowsFileOwnedByCurrentUser(file,run=promisify(execFile),env=process.env) {
 const script="$ErrorActionPreference='Stop';$owner=(Get-Acl -LiteralPath $env:CORTEX_OWNED_FILE).GetOwner([System.Security.Principal.SecurityIdentifier]).Value;$user=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value;[Console]::Out.Write($owner -eq $user)";
 const system=env.SystemRoot||env.SYSTEMROOT;
 const exe=system?win32.join(system,'System32/WindowsPowerShell/v1.0/powershell.exe'):'powershell.exe';
 const r=await run(exe,['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{env:localClientEnvironment({CORTEX_OWNED_FILE:file},env),timeout:5000,maxBuffer:4096,windowsHide:true});
 return r.stdout.trim()==='True';
}
export async function assertPrivateOwner(file,info,{platform=process.platform,getuid=process.getuid,windowsOwner=windowsFileOwnedByCurrentUser}={}) {
 if(!info.isFile())throw Error('login_required');
 if(platform==='win32') {if(!await windowsOwner(file))throw Error('login_required');}
 else if(typeof getuid!=='function'||info.uid!==getuid())throw Error('login_required');
}
export function samePrivatePath(a,b,platform=process.platform) {
 const norm=p=>platform==='win32'?win32.normalize(p).replace(/^\\\\\?\\/,'').toLowerCase():normalize(p);
 return norm(a)===norm(b);
}
export async function readOwnedPrivateFile(file,max=1048576) {
 if(!samePrivatePath(await realpath(file),file))throw Error('login_required');
 const h=await open(file,'r');try{const info=await h.stat();if(info.size>max)throw Error('login_required');await assertPrivateOwner(file,info);return await h.readFile('utf8');}finally{await h.close();}
}
