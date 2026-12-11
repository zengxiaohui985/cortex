export function localClientEnvironment(extra?:NodeJS.ProcessEnv,source?:NodeJS.ProcessEnv):NodeJS.ProcessEnv;
export function windowsFileOwnedByCurrentUser(file:string,run?:any,env?:NodeJS.ProcessEnv):Promise<boolean>;
export function assertPrivateOwner(file:string,info:any,options?:{platform?:string;getuid?:()=>number;windowsOwner?:(file:string)=>Promise<boolean>}):Promise<void>;
export function samePrivatePath(a:string,b:string,platform?:string):boolean;
export function readOwnedPrivateFile(file:string,max?:number):Promise<string>;
