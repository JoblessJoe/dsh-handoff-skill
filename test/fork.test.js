/**
 * Fork regression tests: i18n, extended redaction, config, never-truncate-goal.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { buildTranscript, extractRows, gitSnapshot, redact, writeHandoff } from '../index.js'
import { makeT, resolveLang } from '../i18n.js'

test('resolveLang normalizes unknown codes to English', () => {
  assert.equal(resolveLang('en'), 'en')
  assert.equal(resolveLang('EN-us'), 'en')
  assert.equal(resolveLang('zh'), 'zh')
  assert.equal(resolveLang('zh-CN'), 'zh')
  assert.equal(resolveLang('de'), 'en')
  assert.equal(resolveLang(undefined), 'en')
})

test('makeT: English is default, zh switches labels', () => {
  const en = makeT('en')
  const zh = makeT('zh')
  assert.equal(en('role.user'), 'User')
  assert.equal(zh('role.user'), '用户')
  assert.match(en('omittedNote', 3), /3 middle message\(s\) omitted/)
  assert.match(zh('omittedNote', 3), /中间 3 条已省略/)
  assert.equal(en('nonexistent.key'), 'nonexistent.key')
})

test('redact covers PEM keys, JWTs, connection strings, github_pat_, Slack', () => {
  const input = [
    '-----BEGIN RSA PRIVATE KEY-----',
    'MIIEowIBAAKCAQEA1234567890abcdef',
    '-----END RSA PRIVATE KEY-----',
    'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    'pg postgresql://user:s3cret@db.example.com:5432/mydb',
    'tok github_pat_11ABCDEFG0abcdefghijklmn',
    'slack xoxb-123456789012-abcdefGHIJKL',
  ].join('\n')
  const out = redact(input)
  assert.equal(out.includes('MIIEowIBAAKCAQEA'), false)
  assert.match(out, /\[REDACTED-PRIVATE-KEY\]/)
  assert.equal(out.includes('eyJzdWIiOiIxMjM0NTY3ODkwIn0'), false)
  assert.match(out, /\[REDACTED-JWT\]/)
  assert.equal(out.includes('s3cret@db.example.com'), false)
  assert.match(out, /\[REDACTED-CONNSTRING\]/)
  assert.equal(out.includes('github_pat_11ABCDEFG'), false)
  assert.match(out, /github_pat_\*\*\*/)
  assert.equal(out.includes('xoxb-123456789012'), false)
  // Upstream coverage still intact.
  assert.match(redact('key sk-abcdefghijklmnop'), /sk-\*\*\*/)
  assert.match(redact('AKIAIOSFODNN7EXAMPLE'), /AKIA\*\*\*/)
})

test('buildTranscript never truncates the first user message (the original goal)', () => {
  const long = 'x'.repeat(3000)
  const rows = [
    { kind: 'user', text: long },
    { kind: 'assistant', text: 'a'.repeat(3000) },
  ]
  const out = buildTranscript(rows)
  assert.ok(out.includes(long), 'goal must survive intact')
  assert.match(out, /truncated/, 'assistant wall is still clamped')
})

test('extractRows uses language-independent data keys', () => {
  const rows = extractRows([
    { type: 'user/message', time: 1, data: { content: [{ type: 'text', text: 'hi' }] } },
    { type: 'assistant/message', time: 2, data: { message: { content: [{ type: 'text', text: 'yo' }] } } },
  ])
  assert.deepEqual(rows.map((r) => r.kind), ['user', 'assistant'])
})

test('gitSnapshot returns null outside a git repo (never throws)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-handoff-nogit-'))
  try {
    const snap = await gitSnapshot(dir)
    assert.equal(snap, null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('writeHandoff with language=zh produces the Chinese document', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-handoff-zh-'))
  const silent = (() => { const o = console.error; console.error = () => {}; return { restore() { console.error = o } } })()
  try {
    const events = [
      { type: 'user/message', time: 1, data: { content: [{ type: 'text', text: '目标' }] } },
    ]
    // Simpler: reuse the real mock pattern from transcript.test.js.
    const calls = []
    const fs2 = {
      async resolve(rel, opts) { return { displayPath: resolve(opts.cwd, rel), targetKey: resolve(opts.cwd, rel) } },
      async writeText(target, content) { calls.push(content); return { operation: 'create' } },
    }
    const sessionQuery = {
      async readTitle() { return { title: '登录超时' } },
      async readSession() { return { session: { cwd: dir }, events } },
    }
    const ctx = { get(name) {
      if (name === 'sessionQuery') return sessionQuery
      if (name === 'fs') return fs2
      return undefined
    } }
    const result = await writeHandoff(ctx, { sessionId: 's1' }, { language: 'zh' })
    assert.equal(result.ok, true, result.error)
    const text = calls[0]
    assert.match(text, /# Handoff: 登录超时/)
    assert.match(text, /由 DSH Handoff 插件自动生成/)
    assert.match(text, /References（参考资料）/)
  } finally {
    silent.restore()
    await rm(dir, { recursive: true, force: true })
  }
})

test('writeHandoff English default: staleness caveat + new sections in fallback digest', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-handoff-en-'))
  const silent = (() => { const o = console.error; console.error = () => {}; return { restore() { console.error = o } } })()
  try {
    const calls = []
    const fs2 = {
      async resolve(rel, opts) { return { displayPath: resolve(opts.cwd, rel), targetKey: resolve(opts.cwd, rel) } },
      async writeText(target, content) { calls.push(content); return { operation: 'create' } },
    }
    const events = [
      { type: 'turn/start' },
      { type: 'user/message', time: 1, data: { content: [{ type: 'text', text: 'fix the login timeout' }] } },
      { type: 'assistant/message', time: 2, data: { message: { content: [{ type: 'text', text: 'reproduced it' }] } } },
    ]
    const sessionQuery = {
      async readTitle() { return { title: 'login bug' } },
      async readSession() { return { session: { cwd: dir }, events } },
    }
    const ctx = { get(name) {
      if (name === 'sessionQuery') return sessionQuery
      if (name === 'fs') return fs2
      return undefined
    } }
    const result = await writeHandoff(ctx, { sessionId: 's2' })
    assert.equal(result.ok, true, result.error)
    const text = calls[0]
    assert.match(text, /# Handoff: login bug/)
    assert.match(text, /verify live state \(branches, PRs, issues, files\) before acting/i)
    assert.match(text, /## Decisions & Rejected Approaches/)
    assert.match(text, /## Failed Attempts & Open Questions/)
    assert.match(text, /## References/)
    assert.equal(text.includes('用户'), false, 'no Chinese labels in English mode')
  } finally {
    silent.restore()
    await rm(dir, { recursive: true, force: true })
  }
})

test('system prompt asks for an internal fact inventory before prose', async () => {
  // The inventory-first instruction is the single cheapest measured quality
  // lever (compact-handoff: 70% vs 63% fact recall). Verify it reaches the LLM.
  const dir = await mkdtemp(join(tmpdir(), 'dsh-handoff-inv-'))
  const silent = (() => { const o = console.error; console.error = () => {}; return { restore() { console.error = o } } })()
  try {
    let seenSystem = ''
    const calls = []
    const fs2 = {
      async resolve(rel, opts) { return { displayPath: resolve(opts.cwd, rel), targetKey: resolve(opts.cwd, rel) } },
      async writeText(target, content) { calls.push(content); return { operation: 'create' } },
    }
    const llm = {
      async *stream(options) {
        seenSystem = options.system
        yield { type: 'text-delta', text: '## Status\n- done' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const events = [
      { type: 'turn/start' },
      { type: 'user/message', time: 1, data: { content: [{ type: 'text', text: 'goal' }] } },
    ]
    const sessionQuery = {
      async readTitle() { return { title: 'inv' } },
      async readSession() { return { session: { cwd: dir }, events } },
    }
    const ctx = { get(name) {
      if (name === 'sessionQuery') return sessionQuery
      if (name === 'fs') return fs2
      if (name === 'llm') return llm
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) }
      return undefined
    } }
    const result = await writeHandoff(ctx, { sessionId: 's-inv' })
    assert.equal(result.ok, true, result.error)
    assert.equal(result.mode, 'llm')
    assert.match(seenSystem, /inventory the conversation as tagged one-line facts/)
    assert.match(seenSystem, /\[decision\] lines for choices made AND the reason/)
    assert.match(seenSystem, /do NOT output it/)
  } finally {
    silent.restore()
    await rm(dir, { recursive: true, force: true })
  }
})
