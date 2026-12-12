/**
 * The fork replaced the per-message button with the `/handoff` chat command.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { apply } from '../index.js'

function mockCtx(cwd, events = []) {
  const registered = []
  const fs = {
    async resolve(rel, opts) { return { displayPath: resolve(opts.cwd, rel), targetKey: resolve(opts.cwd, rel) } },
    async writeText() { return { operation: 'create' } },
  }
  const sessionQuery = {
    async readTitle() { return { title: 'cmd test' } },
    async readSession() { return { session: { cwd }, events } },
  }
  return {
    registered,
    ctx: {
      effect(fn) { fn(); return () => {} },
      commands: { register(def) { registered.push(def) } },
      get(name) {
        if (name === 'sessionQuery') return sessionQuery
        if (name === 'fs') return fs
        return undefined
      },
    },
  }
}

test('apply registers the /handoff command with focus hint', () => {
  const { ctx, registered } = mockCtx('/tmp')
  apply(ctx, {})
  assert.equal(registered.length, 1)
  assert.equal(registered[0].name, 'handoff')
  assert.equal(registered[0].input.hint, '[next-session focus]')
})

test('/handoff handler writes the document and returns the fenced resume line', async () => {
  const dir = await mkdtemp(resolve(tmpdir(), 'dsh-handoff-cmd-'))
  const silent = (() => { const o = console.error; console.error = () => {}; return { restore() { console.error = o } } })()
  try {
    const { ctx, registered } = mockCtx(dir)
    apply(ctx, {})
    const def = registered[0]
    const result = await def.handler({
      rawInput: ' focus on retries ',
      agent: { sessionId: 'sess-cmd' },
    })
    assert.equal(result.kind, 'success', result.text)
    assert.match(result.text, /handoff\/handoff-\d{14}-cmd test\.md/)
    assert.match(result.text, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    // Resume line with the FULL path inside a fenced code block (copyable),
    // returned as the command result — no follow-up turn, no composer block.
    assert.match(result.text, /Continue in the next agent chat with:\n```\nRead .*\/handoff\/handoff-\d{14}-cmd test\.md and continue from Next Steps\. Focus: focus on retries\n```/)
  } finally {
    silent.restore()
    await rm(dir, { recursive: true, force: true })
  }
})

test('/handoff handler reports errors as error results', async () => {
  const { ctx, registered } = mockCtx('/tmp')
  apply(ctx, {})
  const result = await registered[0].handler({ rawInput: '', agent: {} })
  assert.equal(result.kind, 'error')
  assert.match(result.text, /sessionId/)
})

test('/handoff handler resolves the session from agent.id (dsh Agent shape)', async () => {
  const dir = await mkdtemp(resolve(tmpdir(), 'dsh-handoff-id-'))
  const silent = (() => { const o = console.error; console.error = () => {}; return { restore() { console.error = o } } })()
  try {
    const { ctx, registered } = mockCtx(dir)
    apply(ctx, {})
    const result = await registered[0].handler({ rawInput: '', agent: { id: 'sess-by-id' } })
    assert.equal(result.kind, 'success', result.text)
    assert.match(result.text, /heuristic fallback/)
  } finally {
    silent.restore()
    await rm(dir, { recursive: true, force: true })
  }
})
