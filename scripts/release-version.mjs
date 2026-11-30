import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {stableVersion,localVersion} from '../app/core/release-contract.mjs';
const root=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const cargoVersion=text=>text.match(/\[package\][\s\S]*?^version = "([^"]+)"/m)?.[1];
const lockVersion=text=>text.match(/name = "cachekeeper"\nversion = "([^"]+)"/)?.[1];
export async function versionState(directory=root){
 const read=async name=>(await fs.readFile(path.join(directory,name),'utf8')).replace(/\r\n/g,'\n');
 const [pkg,lock,plugin,cargo,cargoLock,register,index]=await Promise.all(['package.json','package-lock.json','plugin/.claude-plugin/plugin.json','src-tauri/Cargo.toml','src-tauri/Cargo.lock','plugin/hooks/register.ts','INDEX.md'].map(read));
 return {pkg:JSON.parse(pkg),lock:JSON.parse(lock),plugin:JSON.parse(plugin),cargo,cargoLock,register,index};
}
export async function checkVersions({directory=root,allowLocal=false}={}){
 const s=await versionState(directory),valid=v=>stableVersion(v)||(allowLocal&&localVersion(v));
 if(!valid(s.pkg.version)||!valid(s.plugin.version))throw new Error('Release versions must be stable; local builds cannot be committed for publication.');
 if(s.pkg.version!==s.lock.version||s.pkg.version!==s.lock.packages[''].version||s.pkg.version!==cargoVersion(s.cargo)||s.pkg.version!==lockVersion(s.cargoLock))throw new Error('Application versions differ across package and Rust manifests.');
 if(s.plugin.version!==s.register.match(/\bpluginVersion:\s*['"]([^'"]+)['"]/)?.[1])throw new Error('Connector manifest and runtime versions differ.');
 if(!s.index.includes(`应用版本：${s.pkg.version}；连接插件：${s.plugin.version}`))throw new Error('INDEX.md version identity differs.');
 return {app:s.pkg.version,plugin:s.plugin.version};
}
export async function prepareVersions({directory=root,local=null}={}){
 const s=await versionState(directory),base=v=>v.replace(/-local\.\d+$/,'');
 const app=base(s.pkg.version)+(local===null?'':`-local.${local}`),plugin=base(s.plugin.version)+(local===null?'':`-local.${local}`);
 if(!(local===null?stableVersion(app)&&stableVersion(plugin):Number.isSafeInteger(local)&&local>=1&&localVersion(app)&&localVersion(plugin)))throw new Error('Invalid target version.');
 s.pkg.version=app;s.lock.version=app;s.lock.packages[''].version=app;s.plugin.version=plugin;
 const files={
  'package.json':JSON.stringify(s.pkg,null,2)+'\n','package-lock.json':JSON.stringify(s.lock,null,2)+'\n','plugin/.claude-plugin/plugin.json':JSON.stringify(s.plugin,null,2)+'\n',
  'src-tauri/Cargo.toml':s.cargo.replace(/(\[package\][\s\S]*?^version = ")[^"]+"/m,`$1${app}"`),
  'src-tauri/Cargo.lock':s.cargoLock.replace(/(name = "cachekeeper"\nversion = ")[^"]+"/,`$1${app}"`),
  'plugin/hooks/register.ts':s.register.replace(/(\bpluginVersion:\s*['"])[^'"]+(['"])/,`$1${plugin}$2`),
  'INDEX.md':s.index.replace(/应用版本：[^；\n]+；连接插件：[^。\n]+/,`应用版本：${app}；连接插件：${plugin}`),
 };
 for(const [file,contents] of Object.entries(files))await fs.writeFile(path.join(directory,file),contents);
 return checkVersions({directory,allowLocal:local!==null});
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const localIndex=process.argv.indexOf('--local');
 const result=process.argv.includes('--prepare')?await prepareVersions():localIndex>=0?await prepareVersions({local:Number(process.argv[localIndex+1])}):await checkVersions({allowLocal:process.argv.includes('--allow-local')});
 console.log(JSON.stringify(result));
}
