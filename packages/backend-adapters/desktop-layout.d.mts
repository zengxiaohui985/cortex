export type DesktopLayout={root:string;resources:string;executable:string;product:string;packageFile:string;main:string;data:string;sdk:string;worker:string;identityHelper:string};
export function desktopDataRoot(platform?:string,env?:NodeJS.ProcessEnv):string;
export function desktopLayout(client:string,app:string,platform?:string,env?:NodeJS.ProcessEnv,exists?:(p:string)=>boolean):DesktopLayout|null;
export function findInstalledDesktop(client:string,options?:{platform?:NodeJS.Platform;env?:NodeJS.ProcessEnv;appPath?:string;exists?:(p:string)=>boolean;readdir?:(p:string)=>any[];roots?:string[]}):DesktopLayout|null;
export function discoverTraeCliWindows(env?:NodeJS.ProcessEnv,exists?:(p:string)=>boolean):string|null;
export function readDesktopVersion(layout:DesktopLayout,platform?:string,read?:(p:string,encoding:string)=>any):string;

export function readInstalledPackage(layout:DesktopLayout,read?:(p:string,encoding:string)=>any):any;
