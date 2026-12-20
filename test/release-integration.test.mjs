import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {BridgeRepository} from './native-bridge.mjs';
import {releaseAssets} from '../scripts/lib/release-assets.mjs';
import {PLUGIN_FILES,validateBundle,validateCatalog} from '../app/core/release-contract.mjs';
test('Tauri installers produce a legacy-readable catalog and the complete whitelisted connector bundle',async t=>{
 const root=await fs.mkdtemp(path.resolve('.tmp/release-test-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const sourceRoot=path.join(root,'source'),pkg={version:'0.5.0'},pluginVersion='0.3.0';
 for(const name of [...PLUGIN_FILES,'release-config.json']){
  const relative=['plugin/LICENSE','plugin/THIRD_PARTY_NOTICES.md'].includes(name)?path.basename(name):name;let content=await fs.readFile(relative);
  if(name==='plugin/.claude-plugin/plugin.json')content=Buffer.from(JSON.stringify({...JSON.parse(content),version:pluginVersion}));
  if(name==='plugin/hooks/register.ts')content=Buffer.from(content.toString().replace(/\bpluginVersion:\s*(['"])[^'"]+\1/,`pluginVersion: '${pluginVersion}'`));
  if(name==='release-config.json')content=Buffer.from(JSON.stringify({...JSON.parse(content),tauriUpdaterPublicKey:'synthetic-public-key'}));
  const target=path.join(sourceRoot,relative);await fs.mkdir(path.dirname(target),{recursive:true});await fs.writeFile(target,content);
 }
 await fs.writeFile(path.join(sourceRoot,'package.json'),JSON.stringify(pkg));
 const names=['mac-universal.dmg','mac-universal.app.tar.gz','win-x64.exe','linux-x64.deb','linux-x86_64.AppImage'];
 for(const name of names){const file=path.join(root,`CacheKeeper-${pkg.version}-${name}`);await fs.writeFile(file,'synthetic installer');if(/\.app.tar.gz$|\.exe$|\.AppImage$/.test(name))await fs.writeFile(file+'.sig','synthetic-signature');}
 const catalog=validateCatalog(await releaseAssets({root:sourceRoot,directory:root}));assert.equal(catalog.app.assets.length,names.length);
 assert.equal(catalog.app.assets.find(a=>a.file.endsWith('.AppImage')).arch,'x64');assert.equal(catalog.app.assets.find(a=>a.file.endsWith('.deb')).platform,'linux');
 const bytes=await fs.readFile(path.join(root,catalog.plugin.file));assert.equal(createHash('sha256').update(bytes).digest('hex'),catalog.plugin.sha256);
 const consumer=new BridgeRepository({roots:[path.join(root,'isolated')],transcriptsRoot:path.join(root,'transcripts')});t.after(()=>consumer.close());
 assert.equal(await consumer.request({method:'validateCatalog',catalog}),true);assert.equal(await consumer.request({method:'validateBundle',bundle:JSON.parse(bytes),expected:catalog.plugin}),PLUGIN_FILES.length);
 const files=validateBundle(JSON.parse(bytes),catalog.plugin);assert.equal(files.size,PLUGIN_FILES.length);assert.equal(files.get('plugin/hooks/register.ts').toString(),await fs.readFile(path.join(sourceRoot,'plugin/hooks/register.ts'),'utf8'));
 const feed=JSON.parse(await fs.readFile(path.join(root,'tauri-latest.json'),'utf8'));assert.equal(feed.version,pkg.version);assert.deepEqual(Object.keys(feed.platforms).sort(),['darwin-aarch64','darwin-x86_64','linux-x86_64','windows-x86_64']);
 const local={...JSON.parse(bytes),version:'0.3.0-local.1'};assert.throws(()=>validateBundle(local),/版本/);
});
