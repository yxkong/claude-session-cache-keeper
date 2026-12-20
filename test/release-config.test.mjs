import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
test('Tauri package uses a stable identity, restricted IPC and no bundled sidecar runtime',async()=>{
 const c=JSON.parse(await fs.readFile('src-tauri/tauri.conf.json','utf8')),p=JSON.parse(await fs.readFile('package.json','utf8'));
 assert.equal(c.identifier,'io.yxkong.cachekeeper');assert.equal(c.bundle.externalBin,undefined);assert.equal(p.dependencies.electron,undefined);assert.equal(p.devDependencies.electron,undefined);
 assert.ok(!JSON.stringify(c).includes('dangerousDisableAssetCspModification'));
 const permissions=JSON.parse(await fs.readFile('src-tauri/capabilities/main.json','utf8')).permissions;
 assert.ok(!permissions.some(p=>/fs:|shell:|http:|updater:/.test(p)));
 assert.equal(JSON.parse(await fs.readFile('package-lock.json','utf8')).version,p.version);
});

import path from 'node:path';
import {checkVersions,prepareVersions} from '../scripts/release-version.mjs';
test('one version command prepares a stable release and local versions fail the publication gate',async t=>{
 const base=v=>v.replace(/-local\.\d+$/,'');const app=base(JSON.parse(await fs.readFile('package.json','utf8')).version),plugin=base(JSON.parse(await fs.readFile('plugin/.claude-plugin/plugin.json','utf8')).version);
 const root=await fs.mkdtemp(path.resolve('.tmp/version-test-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 for(const file of ['package.json','package-lock.json','plugin/.claude-plugin/plugin.json','src-tauri/Cargo.toml','src-tauri/Cargo.lock','plugin/hooks/register.ts','INDEX.md']){
  await fs.mkdir(path.dirname(path.join(root,file)),{recursive:true});await fs.copyFile(file,path.join(root,file));
 }
 await prepareVersions({directory:root,local:9});await assert.rejects(checkVersions({directory:root}),/stable/);
 assert.deepEqual(await checkVersions({directory:root,allowLocal:true}),{app:app+'-local.9',plugin:plugin+'-local.9'});
 assert.deepEqual(await prepareVersions({directory:root}),{app,plugin});
 for(const name of ['src-tauri/Cargo.toml','src-tauri/Cargo.lock']){const f=path.join(root,name);await fs.writeFile(f,(await fs.readFile(f,'utf8')).replace(/\n/g,'\r\n'));}
 assert.deepEqual(await checkVersions({directory:root}),{app,plugin});
 const file=path.join(root,'plugin/hooks/register.ts');await fs.writeFile(file,(await fs.readFile(file,'utf8')).replace(`pluginVersion: '${plugin}'`,"pluginVersion: '0.0.0'"));
 await assert.rejects(checkVersions({directory:root}),/runtime/);
});

import {execFileSync} from 'node:child_process';
test('signed packaging gives the Tauri CLI the same public key as the runtime',async()=>{
 execFileSync(process.execPath,['scripts/package.mjs','--config-only'],{env:{...process.env,TAURI_SIGNING_PRIVATE_KEY:'synthetic-signing-key'}});
 const config=JSON.parse(await fs.readFile('release-config.json','utf8')),build=JSON.parse(await fs.readFile('.tmp/tauri-build.json','utf8'));
 assert.ok(config.tauriUpdaterPublicKey);assert.equal(build.plugins.updater.pubkey,config.tauriUpdaterPublicKey);assert.equal(build.bundle.createUpdaterArtifacts,true);
 assert.ok(!JSON.stringify(build).includes('synthetic-signing-key'));
});
