import {existsSync,readdirSync,readFileSync,openSync,readSync,closeSync} from 'node:fs';
import {homedir} from 'node:os';
import {win32,posix} from 'node:path';
const pathFor=p=>p==='win32'?win32:posix;
export function desktopDataRoot(platform=process.platform,env=process.env) {
 if(platform==='win32') {
  const roaming=env.APPDATA||(env.USERPROFILE?win32.join(env.USERPROFILE,'AppData','Roaming'):null);
  if(!roaming)throw Error('desktop_data_unavailable');return roaming;
 }
 if(platform==='darwin')return posix.join(env.HOME||homedir(),'Library/Application Support');
 throw Error('unsupported_platform');
}
export function desktopLayout(client,app,platform=process.platform,env=process.env,exists=existsSync) {
 const p=pathFor(platform);
 if(!['darwin','win32'].includes(platform)||!['trae','qoder'].includes(client))return null;
 let root=p.normalize(app);
 if(platform==='win32'&&/\.exe$/i.test(root))root=p.dirname(root);
 if(platform==='darwin') {const i=root.indexOf('.app/');if(i>=0)root=root.slice(0,i+4);}
 const resources=p.join(root,platform==='darwin'?'Contents/Resources':'resources');
 const appSource=p.join(resources,'app');
 const executable=platform==='darwin'?p.join(root,'Contents/MacOS',client==='qoder'?'Qoder':'Electron'):
  [client==='qoder'?'Qoder.exe':'Trae CN.exe',client==='qoder'?'Qoder-app.exe':'TRAE CN.exe'].map(n=>p.join(root,n)).find(exists);
 if(!executable)return null;
 return {root,resources,executable,product: p.join(client==='qoder'?resources:appSource,'product.json'),
  packageFile:p.join(appSource,'package.json'),main:p.join(appSource,'out/main.js'),
  data:p.join(desktopDataRoot(platform,env),client==='qoder'?'com.qoder.app.stable':'Trae CN'),
  sdk:p.join(resources,'app.asar/node_modules/@qoder-ai/qoder-agent-sdk/dist/index.js'),
  worker:p.join(resources,'app.asar.unpacked/node_modules/@qoder-ai/qoder-agent-sdk/dist/_worker/qoder-worker-runtime.obf.mjs'),
  identityHelper:p.join(resources,'umid',platform==='win32'?'runtime-info.exe':'runtime-info')};
}
export function findInstalledDesktop(client,options={}) {
 const platform=options.platform??process.platform,env=options.env??process.env,p=pathFor(platform),exists=options.exists??existsSync,readDir=options.readdir??(d=>readdirSync(d));
 const explicit=options.appPath??env[client==='trae'?'CORTEX_TRAE_APP':'GATEWAY_QODER_APP'];
 const roots=explicit?[explicit]:platform==='darwin'?[`/Applications/${client==='trae'?'Trae CN':'Qoder'}.app`,p.join(env.HOME||homedir(),'Applications',`${client==='trae'?'Trae CN':'Qoder'}.app`)]:platform==='win32'?[
  ...(env.LOCALAPPDATA?[p.join(env.LOCALAPPDATA,'Programs',client==='trae'?'Trae CN':'Qoder'),p.join(env.LOCALAPPDATA,client==='trae'?'Trae CN':'Qoder')]:[]),
  ...[env.ProgramFiles,env['ProgramFiles(x86)']].filter(Boolean).map(base=>p.join(base,client==='trae'?'Trae CN':'Qoder')),
  ...(options.roots??[])
 ]:[];
 const inspect=(root,depth)=>{
  const layout=desktopLayout(client,root,platform,env,exists);
  if(layout&&exists(layout.product)&&exists(layout.executable))return layout;
  if(depth===0||platform!=='win32')return null;
  let dirs;try{dirs=readDir(root)}catch{return null;}
  // Search only within known installation roots, never project runtime/data directories.
  for(const name of dirs){const n=typeof name==='string'?name:name.name;if(!n||!(/^(?:app(?:-.*)?|current|versions?|[v]?\d[\w.-]*)$/i.test(n)))continue;const found=inspect(p.join(root,n),depth-1);if(found)return found;}
  return null;
 };
 for(const root of roots){const found=inspect(root,2);if(found)return found;}
 return null;
}
export function discoverTraeCliWindows(env=process.env,exists=existsSync) {
 const dirs=[...(env.PATH||env.Path||'').split(';'),env.TRAECLI_INSTALL_DIR,
  ...(env.LOCALAPPDATA?[win32.join(env.LOCALAPPDATA,'Programs/TraeCLI/bin'),win32.join(env.LOCALAPPDATA,'Programs/TraeX/bin'),win32.join(env.LOCALAPPDATA,'TraeCLI')]:[]),
  ...(env.USERPROFILE?[win32.join(env.USERPROFILE,'.local/bin'),win32.join(env.USERPROFILE,'.trae/bin')]:[])].filter(Boolean);
 for(const dir of dirs)for(const name of ['traex.exe','traecli.exe']){
  const candidate=win32.join(dir.replace(/^"|"$/g,''),name);if(exists(candidate))return candidate;
  // Preserve POSIX-shaped discovery fixtures and MSYS-style paths without shell execution.
  const compatible=posix.join(dir,name);if(compatible!==candidate&&exists(compatible))return compatible;
 }
 return null;
}
export function readInstalledPackage(layout,read=readFileSync) {
 if(existsSync(layout.packageFile))return JSON.parse(read(layout.packageFile,'utf8'));
 const archive=pathFor(process.platform).join(layout.resources,'app.asar');
 const fd=openSync(archive,'r');try{
  const prefix=Buffer.alloc(16);if(readSync(fd,prefix,0,16,0)!==16)throw Error('client_incompatible');
  const headerBytes=prefix.readUInt32LE(12),base=8+prefix.readUInt32LE(4);
  if(headerBytes<2||headerBytes>16*1048576||base<16+headerBytes)throw Error('client_incompatible');
  const header=Buffer.alloc(headerBytes);if(readSync(fd,header,0,headerBytes,16)!==headerBytes)throw Error('client_incompatible');
  const entry=JSON.parse(header.toString()).files?.['package.json'];
  if(!entry||!Number.isSafeInteger(entry.size)||entry.size<2||entry.size>1048576||!/^\d+$/.test(entry.offset))throw Error('client_incompatible');
  const data=Buffer.alloc(entry.size);if(readSync(fd,data,0,data.length,base+Number(entry.offset))!==data.length)throw Error('client_incompatible');return JSON.parse(data.toString());
 }finally{closeSync(fd);}
}
export function readDesktopVersion(layout,platform=process.platform,read=readFileSync) {
 let version;
 if(platform==='darwin'){
  const plist=read(posix.join(layout.root,'Contents/Info.plist'),'utf8');
  version=plist.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/)?.[1];
 }
 if(!version)version=readInstalledPackage(layout,read).version;
 if(typeof version!=='string'||!(/^[\w.+-]{1,100}$/.test(version)))throw Error('client_incompatible');return version;
}
