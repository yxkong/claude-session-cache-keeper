import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { BridgeRepository } from './native-bridge.mjs';

const fresh = async t => {
  const dir = await fs.mkdtemp(path.resolve('.tmp/bridge-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'sessions'), { recursive: true });
  const write = async (id, extra = {}) => fs.writeFile(path.join(dir, 'sessions', `${id}.json`), JSON.stringify({ schema: 1, id, sessionId: `SID-${id}`, pluginVersion: '0.2.0', title: 'Synthetic session', project: '/work/demo', model: 'model-test', active: true, heartbeat: Date.now(), enabled: false, controlRevision: '', policy: { minSeconds: 260, maxSeconds: 280, maxAttempts: 6, minCachedTokens: 0 }, attempts: 0, nextAt: 0, lastCacheAt: 0, cacheTokens: 0, phase: 'off', readTokens: 0, writeTokens: 0, outputTokens: 0, lastHit: null, ...extra }));
  const repo = new BridgeRepository({ roots: [dir], transcriptsRoot: path.join(dir, 'transcripts') }); t.after(() => repo.close()); return { dir, write, repo };
};

test('only explicitly selected online sessions receive control files', async t => {
  const w = await fresh(t); await w.write('a'); await w.write('b');
  const state = await w.repo.refresh(); assert.equal(state.length, 2);
  await w.repo.save('a', { enabled: true, policy: state.find(s => s.id === 'a').policy });
  const control = JSON.parse(await fs.readFile(path.join(w.dir, 'controls/a.json')));
  assert.equal(control.enabled, true); assert.equal(control.id, 'a');
  await assert.rejects(fs.access(path.join(w.dir, 'controls/b.json')));
});
test('stale, foreign IDs, invalid policy and path traversal cannot spend', async t => {
  const w = await fresh(t); await w.write('a', { heartbeat: Date.now() - 60_000 }); await w.repo.refresh();
  const policy = { minSeconds: 260, maxSeconds: 280, maxAttempts: 6, minCachedTokens: 0 };
  await assert.rejects(w.repo.save('a', { enabled: true, policy }), /离线/);
  await assert.rejects(w.repo.save('../escape', { enabled: true, policy }));
  await assert.rejects(w.repo.save('missing', { enabled: true, policy }));
  await assert.rejects(w.repo.save('a', { enabled: true, policy: { ...policy, maxAttempts: 0 } }));
});
test('partial status writes preserve the last valid snapshot', async t => {
  const w = await fresh(t); await w.write('a'); await w.repo.refresh();
  await fs.writeFile(path.join(w.dir, 'sessions/a.json'), '{');
  const state = await w.repo.refresh(); assert.equal(state[0].sessionId, 'SID-a');
});
test('custom attempt budgets require the upgraded executor and never silently fall back to six',async t=>{
  const w=await fresh(t);await w.write('a');let [s]=await w.repo.refresh();
  await assert.rejects(w.repo.save('a',{enabled:false,policy:{...s.policy,maxAttempts:99}}),/旧执行器/);
  await w.write('a',{pluginVersion:'0.2.1',capabilities:{customAttemptBudget:true}});[s]=await w.repo.refresh();
  await w.repo.save('a',{enabled:false,policy:{...s.policy,maxAttempts:99}});
  assert.equal(JSON.parse(await fs.readFile(path.join(w.dir,'controls/a.json'),'utf8')).policy.maxAttempts,99);
});
test('legacy connections can be stopped but cannot be enabled by the new app', async t => {
  const w = await fresh(t); await w.write('a', { pluginVersion: '0.1.2', enabled: true }); const [s] = await w.repo.refresh();
  await assert.rejects(w.repo.save('a', { enabled: true, policy: s.policy }), /旧版/);
  await w.repo.save('a', { enabled: false, policy: s.policy });
  assert.equal(JSON.parse(await fs.readFile(path.join(w.dir, 'controls/a.json'))).enabled, false);
});
test('real transcript title metadata wins over directory names and body text', async t => {
  const w = await fresh(t); await w.write('a', { title: 'project' });
  const dir = path.join(w.dir, 'transcripts/project'); await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'SID-a.jsonl');
  await fs.writeFile(file, JSON.stringify({ type: 'custom-title', customTitle: '正确会话名称' }) + '\n' + JSON.stringify({ type: 'user', message: { content: '{"type":"custom-title","customTitle":"wrong"}' } }) + '\n');
  assert.equal((await w.repo.refresh())[0].title, '正确会话名称');
  await fs.appendFile(file, JSON.stringify({ type: 'custom-title', customTitle: '已重命名的会话' }) + '\n');
  assert.equal((await w.repo.refresh())[0].title, '已重命名的会话');
});

test('model rules default off, persist deduplicated IDs and never write per-session controls', async t => {
  const w = await fresh(t);
  assert.deepEqual(await w.repo.modelRules(), { schema: 1, models: [] });
  await w.write('a'); await w.repo.refresh();
  await w.repo.saveModelRules({ schema: 1, models: ['provider/custom-model', 'model-test', 'model-test'] });
  const reopened = new BridgeRepository({ roots: [w.dir], transcriptsRoot: path.join(w.dir, 'transcripts') });
  t.after(()=>reopened.close());
  assert.deepEqual(await reopened.modelRules(), { schema: 1, models: ['provider/custom-model', 'model-test'] });
  await assert.rejects(fs.access(path.join(w.dir, 'controls/a.json')));
  for (const input of [null, { schema: 2, models: [] }, { schema: 1, models: [''] }, { schema: 1, models: ['bad model'] }, { schema: 1, models: [42] }]) {
    await assert.rejects(w.repo.saveModelRules(input), /模型 ID/);
  }
  assert.equal((await w.repo.modelRules()).models.length, 2);
  await fs.writeFile(path.join(w.dir, 'model-rules.json'), '{');
  await assert.rejects(w.repo.modelRules());
  await w.repo.saveModelRules({ schema: 1, models: [] });
  assert.deepEqual((await w.repo.modelRules()).models, []);
});
test('stop all also overrides model rules before executors acknowledge automatic activation', async t => {
  const w = await fresh(t);
  await w.write('a', { capabilities: { autoModelRules: true, customAttemptBudget: true } });
  await w.write('b');
  await w.repo.saveModelRules({ schema: 1, models: ['model-test'] });
  await w.repo.stopAll();
  assert.equal(JSON.parse(await fs.readFile(path.join(w.dir, 'controls/a.json'), 'utf8')).enabled, false);
  await assert.rejects(fs.access(path.join(w.dir, 'controls/b.json')));
  assert.deepEqual((await w.repo.modelRules()).models, ['model-test']);
});
test('optional model catalogs are bounded and malformed snapshot metadata is rejected', async t => {
  const w=await fresh(t);
  await w.write('a',{modelOptions:['valid-model'],modelOptionsStatus:'available',configuredModel:'sonnet'});
  assert.deepEqual((await w.repo.refresh())[0].modelOptions,['valid-model']);
  await w.write('b',{modelOptions:['bad model']});await w.write('c',{modelOptions:Array(101).fill('model')});
  assert.equal((await w.repo.refresh()).length,1);
});
test('automatic policy persistence rejects invalid settings and preserves the prior rules', async t => {
  const w = await fresh(t), policy = { minSeconds: 250, maxSeconds: 270, maxAttempts: 12, minCachedTokens: 1000 };
  await w.repo.saveModelRules({ schema: 1, models: ['custom-model'], policy });
  assert.deepEqual((await w.repo.modelRules()).policy, policy);
  await assert.rejects(w.repo.saveModelRules({ schema: 1, models: ['custom-model'], policy: { ...policy, maxAttempts: 0 } }));
  assert.equal((await w.repo.modelRules()).policy.maxAttempts, 12);
});
