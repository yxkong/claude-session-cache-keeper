import type { EngineInterface } from 'claude-code'
import { validUsage } from './policy'

export type Identity = { connectionId: string; sessionId: string; project: string; title: string; model: string; configuredModel: string }
export function historyUsage(value: any) {
  if (!validUsage(value)) return null
  const split = value.cache_creation
  return {
    input: value.input_tokens, read: value.cache_read_input_tokens, write: value.cache_creation_input_tokens, output: value.output_tokens,
    ...(Number.isSafeInteger(split?.ephemeral_5m_input_tokens) ? { write5m: split.ephemeral_5m_input_tokens } : {}),
    ...(Number.isSafeInteger(split?.ephemeral_1h_input_tokens) ? { write1h: split.ephemeral_1h_input_tokens } : {}),
  }
}
export function createHistory($: EngineInterface, root: string, identity: Identity) {
  let sequence = 0, writing = Promise.resolve()
  return {
    async record(kind: string, at: number, detail: Record<string, unknown> = {}): Promise<string> {
      const n = ++sequence, id = `${identity.connectionId}_${n}`
      const value: Record<string, unknown> = { schema: 1, ...identity, ...detail, id, sequence: n, kind, at }
      if (kind === 'keepalive-start') value.requestId = id
      const file = `${root}/history/${id}.json`
      const operation = writing.catch(() => {}).then(async () => {
        await $.fs.write(file, JSON.stringify(value))
        // Supported hosts expose write but not necessarily rename. Readers only
        // consume an immutable event after its matching commit marker is complete.
        await $.fs.write(`${root}/history/${id}.commit`, JSON.stringify({ id }))
      })
      writing = operation
      await operation
      return id
    },
  }
}
export type History = ReturnType<typeof createHistory>
