import type { EngineInterface, Register } from 'claude-code'
import { defaults, limits, POLL_MS, fresh, configure, mainStarted, mainAnswered, mainFinished, due, beginAttempt, finishAttempt, validatePolicy, validateModelRules, withinCacheWindow } from './policy'
import type { State, Usage, Policy } from './policy'
import { createHistory, historyUsage } from './history'
import type { History } from './history'

type Runtime = {
  state: State; root: string; id: string; sessionId: string; project: string; model: string; sessionModel: string;
  title: string; surface: string | null; revision: string; ended: boolean; polling: boolean;
  timer: { cancel(): void } | null; writing: Promise<void>; hadStep: boolean; cacheInvalidated: boolean; turnId: string | null;
  reconnecting: boolean; binding: Promise<void> | null; generation: number;
  automatic: boolean; autoStopped: boolean;
  modelOptions: string[]; modelOptionsStatus: 'available' | 'unavailable'; modelOptionsAt: number;
  history: History | null; historyError: string;
}
const clean = (text: string) => text.replace(/[\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80)
const safe = (text: string) => text.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128)

async function publish($: EngineInterface, r: Runtime) {
  r.writing = r.writing.catch(() => {}).then(async () => {
    await $.fs.write(`${r.root}/sessions/${r.id}.json`, JSON.stringify({
      schema: 1, bridgeProtocol: 1, capabilities: { customAttemptBudget: true, autoModelRules: true, autoModelPolicy: true, modelOptions: true, sessionHistory: true, maxIntervalSeconds: limits.maxSeconds }, pluginVersion: '0.4.0', id: r.id, sessionId: r.sessionId, project: r.project, model: r.model,
      configuredModel: r.sessionModel, modelOptions: r.modelOptions, modelOptionsStatus: r.modelOptionsStatus,
      title: r.title, surface: r.surface, heartbeat: await $.clock.now(), active: !r.ended,
      controlRevision: r.revision, autoEnabled: r.automatic && r.state.enabled, historyError: r.historyError, ...r.state,
    }))
  })
  return r.writing
}
async function record($: EngineInterface, r: Runtime, kind: string, at: number, detail: Record<string, unknown> = {}) {
  try { await r.history?.record(kind, at, { model: r.model, configuredModel: r.sessionModel, ...detail }) }
  catch { r.historyError = '部分历史记录未能保存，累计用量与费用可能不完整。' }
}
async function readModelOptions($: EngineInterface, r: Runtime, now: number) {
  if (r.modelOptionsAt && now < r.modelOptionsAt + 30_000) return
  r.modelOptionsAt = now
  const generation = r.generation
  let models: string[] = []
  try {
    // Only export the model row, never other configuration values or credentials.
    const row = (await $.config.list()).find(row => row.key === 'model')
    if (row?.kind === 'choice' && Array.isArray(row.options)) {
      models = [...new Set(row.options.filter(id => typeof id === 'string' && id.length > 0 && id.length <= 256 && !/\s|[\x00-\x1f\x7f]/.test(id)))].slice(0, 100)
    }
  } catch { /* Some hosts do not expose model choices; session IDs remain usable. */ }
  if (generation !== r.generation || r.ended) return
  r.modelOptions = models; r.modelOptionsStatus = models.length ? 'available' : 'unavailable'
}
function setModel(r: Runtime, model: string) {
  if (model === r.model) return
  r.model = model
  // A cache observed for one model cannot authorize a fork on another model.
  r.state.epoch++; r.state.lastCacheAt = 0; r.state.cacheTokens = 0; r.state.nextAt = 0
  r.cacheInvalidated = true
}
async function readControl($: EngineInterface, r: Runtime, now: number, requestModel?: string) {
  const state = r.state, epoch = state.epoch
  const model = await $.session.model()
  if (r.state !== state || state.epoch !== epoch || r.ended) return
  if (model !== r.sessionModel) { r.sessionModel = model; setModel(r, model) }
  if (requestModel) setModel(r, requestModel)
  const controlEpoch = state.epoch
  const current = () => r.state === state && state.epoch === controlEpoch && !r.ended
  let text: string | undefined
  try { text = await $.fs.read(`${r.root}/controls/${r.id}.json`) } catch { /* An unseen control may be absent. */ }
  if (!current()) return
  if (text === undefined) {
    // Missing/invalid rules fail closed. An explicit stop lasts for this connection.
    let enabled = false
    let policy = state.policy
    if (!r.autoStopped && !r.revision) {
      try {
        const rules = JSON.parse(await $.fs.read(`${r.root}/model-rules.json`))
        enabled = !r.autoStopped && !r.revision && validateModelRules(rules) && (rules.models.includes(r.model) || rules.models.includes(r.sessionModel))
        if (enabled) policy = rules.policy || defaults
      } catch { /* No rules means default off. */ }
    }
    if (!current()) return
    r.automatic = enabled
    const changed = (Object.keys(defaults) as (keyof Policy)[]).some(key => policy[key] !== state.policy[key])
    if (enabled !== state.enabled || (enabled && changed)) configure(state, policy, enabled, now, Math.random)
    return
  }
  let control: any
  try { control = JSON.parse(text) } catch { /* Malformed controls must never fall through to automatic activation. */ }
  if (control?.schema !== 1 || control.id !== r.id || typeof control.revision !== 'string'
    || typeof control.enabled !== 'boolean' || !validatePolicy(control.policy)) {
    r.automatic = false
    configure(r.state, r.state.policy, false, now, Math.random)
    return
  }
  if (control.revision === r.revision) return
  r.revision = control.revision; r.automatic = false; r.autoStopped = false
  configure(r.state, control.policy, control.enabled, now, Math.random)
}
async function runAttempt($: EngineInterface, r: Runtime, at: number) {
  const state = r.state
  if (!await ensureSession($, r) || r.state !== state || !due(state, await $.clock.now())) return
  const epoch = beginAttempt(state)
  let sentAt = at
  let usage: Usage | null = null
  const history = r.history, model = r.model, configuredModel = r.sessionModel
  let requestId = '', sent = false
  try {
    // Publish the counted attempt before spending. A broken bridge fails closed.
    await publish($, r)
    if (!await ensureSession($, r) || r.state !== state) { state.inFlight = false; return }
    await readControl($, r, await $.clock.now())
    if (!await ensureSession($, r)) { state.inFlight = false; return }
    sentAt = await $.clock.now()
    if (r.state !== state || epoch !== state.epoch || !state.enabled || state.busy || r.ended
      || !withinCacheWindow(state, sentAt)) { state.inFlight = false; return }
    if (!history) throw new Error('History unavailable')
    // Persist before spending. Each connection owns its immutable event names.
    requestId = await history.record('keepalive-start', sentAt, { model, configuredModel })
    sentAt = await $.clock.now()
    if (r.state !== state || epoch !== state.epoch || !state.enabled || state.busy || r.ended || !withinCacheWindow(state, sentAt)) {
      await history.record('keepalive-result', sentAt, { requestId, model, configuredModel, status: 'cancelled', eligible: false, usage: { input: 0, read: 0, write: 0, output: 0 } })
      state.inFlight = false; return
    }
    sent = true
    const result: any = await $.model.fork({ prompt: 'Reply with exactly: ok. Do not explain or perform any task.' })
    if (result && result.isAnswered !== false) usage = result.usage ?? null
  } catch { /* No retry: a failed send still consumes one attempt. */ }
  if (requestId) {
    try { await history!.record('keepalive-result', sentAt, { requestId, model, configuredModel, usage: historyUsage(usage), eligible: r.state === state && epoch === state.epoch && !r.ended, status: !usage ? 'error' : usage.cache_read_input_tokens >= state.cacheTokens * 0.9 && usage.cache_read_input_tokens > 0 && usage.cache_creation_input_tokens < usage.cache_read_input_tokens * 0.1 ? 'hit' : 'miss' }) }
    catch { r.historyError = '保活结果未能保存，费用按未知处理；已停止本轮。'; state.stopped = 'error' }
  } else if (!sent) { r.historyError = '历史记录无法保存，未发送保活请求。' }
  if (r.state !== state) { state.inFlight = false; return }
  finishAttempt(state, usage, sentAt, epoch, Math.random)
  await publish($, r).catch(() => {})
}
async function tick($: EngineInterface, r: Runtime) {
  if (r.polling || (r.ended && !r.reconnecting)) return
  r.polling = true
  try {
    if (!await ensureSession($, r)) return
    const now = await $.clock.now()
    await readControl($, r, now)
    await readModelOptions($, r, now)
    const send = due(r.state, now)
    await publish($, r)
    if (send && !r.state.inFlight) void runAttempt($, r, now)
  } catch {
    configure(r.state, r.state.policy, false, await $.clock.now(), Math.random)
  } finally { r.polling = false }
}
async function bind($: EngineInterface, r: Runtime, surface: string | null) {
  const generation = ++r.generation
  if (r.id) {
    r.ended = true; r.reconnecting = true
    configure(r.state, r.state.policy, false, await $.clock.now(), Math.random)
    await publish($, r)
    await record($, r, 'end', await $.clock.now())
  }
  const sessionId = await $.session.id()
  const project = await $.session.cwd()
  const model = await $.session.model()
  const home = await $.env.get('HOME') || await $.env.get('USERPROFILE')
  if (!home) throw new Error('CacheKeeper cannot find the user home directory')
  const root = await $.env.get('CACHE_KEEPER_DATA_DIR') || `${home.replace(/\\/g, '/')}/.cache-keeper`
  const messages = await $.session.messages()
  const now = await $.clock.now()
  if (generation !== r.generation) return
  r.timer?.cancel()
  r.state = fresh(); r.ended = false; r.reconnecting = false; r.revision = ''; r.hadStep = false; r.cacheInvalidated = false; r.turnId = null; r.surface = surface
  r.automatic = false; r.autoStopped = false
  r.sessionId = sessionId; r.project = project; r.model = model; r.sessionModel = model; r.root = root
  r.modelOptions = []; r.modelOptionsStatus = 'unavailable'; r.modelOptionsAt = 0
  r.id = `${safe(sessionId)}-${now.toString(36)}-${Math.floor(Math.random() * 0x100000000).toString(36)}`
  r.title = clean(messages.find(m => m.role === 'user' && m.text.trim())?.text || r.project.split('/').pop() || r.sessionId)
  r.historyError = ''
  r.history = createHistory($, root, { connectionId: r.id, sessionId, project, title: clean(project.split(/[\\/]/).pop() || sessionId), model, configuredModel: model })
  await record($, r, 'start', now)
  await readControl($, r, now)
  await readModelOptions($, r, now)
  await publish($, r)
  if (generation === r.generation && !r.ended) r.timer = $.clock.every(POLL_MS, () => { void tick($, r) })
}
async function ensureSession($: EngineInterface, r: Runtime): Promise<boolean> {
  if (!r.id || (r.ended && !r.reconnecting)) return false
  if (r.binding) { await r.binding; return !r.ended }
  const sid = await $.session.id()
  if (sid === r.sessionId) return !r.ended
  // A clear/resume does not re-fire session.start for an already loaded mod.
  // Serialize rebinding; controls are always tied to a fresh connection ID.
  if (!r.binding) r.binding = bind($, r, r.surface)
  try { await r.binding } finally { r.binding = null }
  return !r.ended
}

export const register: Register = on => {
  const r: Runtime = {
    state: fresh(), root: '', id: '', sessionId: '', project: '', model: '', sessionModel: '', title: '', surface: null,
    revision: '', ended: false, polling: false, timer: null, writing: Promise.resolve(), hadStep: false, cacheInvalidated: false,
    turnId: null, reconnecting: false, binding: null, generation: 0, automatic: false, autoStopped: false,
    modelOptions: [], modelOptionsStatus: 'unavailable', modelOptionsAt: 0,
    history: null, historyError: '',
  }
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    await bind($, r, e.surface)
    await $.command.register({ name: 'cache-keeper', description: '查看本会话缓存保活状态；off 停止本会话。开启与设置请在 CacheKeeper 应用操作。', argumentHint: '[status | off]', immediate: true })
    return result
  })
  on('command.run', { command: 'cache-keeper' }, async ($, e) => {
    await ensureSession($, r)
    if (e.args.trim() === 'off') {
      r.autoStopped = true; r.automatic = false
      r.state.epoch++
      configure(r.state, r.state.policy, false, await $.clock.now(), Math.random)
      await publish($, r)
    }
    return { text: `${r.title}\n保活${r.state.enabled ? '已开启' : '已关闭'} · ${r.state.attempts}/${r.state.policy.maxAttempts} 次 · ${r.state.policy.minSeconds}–${r.state.policy.maxSeconds} 秒\n状态：${r.state.phase}。在 CacheKeeper 应用中选择这条会话进行设置。` }
  })
  on('turn.start', async ($, e, next) => {
    if (!e.agentId && await ensureSession($, r)) {
      r.hadStep = false; r.cacheInvalidated = false; r.turnId = e.turnId; r.state.busy = true
    }
    return next(e)
  })
  on('turn.step', async function* ($, e, next) {
    const main = !e.agentId && await ensureSession($, r) && r.turnId === e.turnId
    const state = r.state
    const at = await $.clock.now()
    if (main) {
      r.hadStep = true
      await readControl($, r, at, e.model)
      mainStarted(state, at)
    }
    const epoch = state.epoch
    const history = main ? r.history : null, configuredModel = r.sessionModel
    let result
    try { result = yield* next(e) }
    catch (error) {
      if (history) { try { await history.record('request', at, { model: e.model, configuredModel, usage: null }) } catch { r.historyError = '正常请求历史未能保存。' } }
      throw error
    }
    if (history) { try { await history.record('request', at, { model: e.model, configuredModel, usage: historyUsage(result.usage) }) } catch { r.historyError = '正常请求历史未能保存。' } }
    if (main && r.state === state && !r.ended && state.epoch === epoch) {
      mainAnswered(state, result.usage, at); await publish($, r)
    }
    return result
  })
  on('turn.complete', async ($, e, next) => {
    const state = r.state, turnId = r.turnId
    const result = await next(e)
    if (e.agentId || turnId !== e.turnId || !await ensureSession($, r)
      || r.state !== state || r.turnId !== turnId) return result
    const now = await $.clock.now()
    // The fallback is only for hosts that did not expose turn.step, and uses
    // the beginning of the response, never its completion, as the cache clock.
    if (!r.hadStep && !r.cacheInvalidated && e.usage) {
      const at = now - e.durationMs
      await readControl($, r, now, e.usage.model)
      if (r.state !== state || r.turnId !== turnId || r.ended) return result
      mainStarted(state, at); mainAnswered(state, e.usage, at)
      await record($, r, 'request', at, { usage: historyUsage(e.usage) })
    }
    r.hadStep = false; r.turnId = null
    mainFinished(r.state, now, Math.random)
    if (e.isAborted) {
      r.autoStopped = true; r.automatic = false
      configure(r.state, r.state.policy, false, now, Math.random)
    }
    await publish($, r)
    return result
  })
  on('session.end', async ($, e, next) => {
    if (e.sessionId !== r.sessionId) return next(e)
    r.generation++
    r.ended = true; r.timer?.cancel(); r.timer = null
    r.reconnecting = e.reason === 'clear' || e.reason === 'resume'
    r.turnId = null
    await record($, r, 'end', await $.clock.now())
    configure(r.state, r.state.policy, false, await $.clock.now(), Math.random)
    await publish($, r).catch(() => {})
    // Keep only an identity watcher across clear/resume; it cannot send while
    // the old ID remains current. An actual exit leaves no timer behind.
    if (r.reconnecting) r.timer = $.clock.every(POLL_MS, () => { void tick($, r) })
    return next(e)
  })
  on('session.append', { door: 'notice' }, async ($, e, next) => {
    const state = r.state
    const result = await next(e)
    if (!e.agentId && e.message.name === 'compact_boundary' && await ensureSession($, r) && r.state === state) {
      state.epoch++; state.lastCacheAt = 0; state.nextAt = 0; state.cacheTokens = 0
      // Turn totals can include pre-compaction requests. Only a subsequent
      // turn.step may establish a new cache clock for this ongoing turn.
      r.cacheInvalidated = true
      await record($, r, 'cache-reset', await $.clock.now())
      due(state, await $.clock.now())
      await publish($, r)
    }
    return result
  })
}
