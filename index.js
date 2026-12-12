/**
 * dsh-handoff-button — Host half (static bundle). FORK: English default + i18n.
 *
 * Fork changes over upstream whiteS18/dsh-handoff-button v0.1.6:
 *   - i18n: all user-facing strings moved to i18n.js (EN default, ZH legacy).
 *     Row-kind DATA keys are now language-independent (`user`/`assistant`/
 *     `omitted`); Chinese labels are display-only.
 *   - Config schema (Plugins settings page): language, maxRows, wordCap,
 *     llmTimeoutMs.
 *   - Document template: + staleness caveat ("verify state before acting"),
 *     + Decisions & Rejected Approaches / Failed Attempts sections in the
 *     LLM prompt and the fallback digest, + live git snapshot at write time.
 *   - Redaction: PEM private keys, JWTs, github_pat_, Slack tokens, DB
 *     connection strings, proj-/pk- keys.
 *   - LLM call: timeout + one retry before falling back to the digest.
 *   - The original goal (first user message) is never truncated in the
 *     transcript.
 *
 * Registers an exact HTTP route `POST /handoff/write` on the DSH web server.
 * The browser client bundle fetches this route when the user clicks the
 * handoff button. The handler:
 *   1. reads the session title and log (sessionQuery),
 *   2. builds a compact handoff document with the LLM (summarizes, per the
 *      original handoff skill: no raw transcript, reference by path, redact
 *      secrets, suggest skills), falling back to a heuristic digest when the
 *      model call is unavailable,
 *   3. writes it to `<workspace>/handoff/handoff-{yyyymmddhhmmss}-{title}.md`
 *      (parent dir auto-created by the fs backend).
 *
 * The write is a trusted UI action (the user clicked the button), not a
 * model tool call. The per-call fs policy is therefore pinned to the
 * SESSION cwd as `workspace-write`. Calling `sandboxPolicy.resolve()` with
 * no session stamps the HOST fallback workspaceRoot — typically a different
 * directory — and workspace-write then denies `<cwd>/handoff/...` with
 * `file access denied under workspace-write mode`. Approval-never sessions
 * cannot escalate, so the stamped policy must already allow the write; if
 * the sandboxed backend still refuses, we fall back to a direct host write
 * of the same path.
 *
 * References are rebased to the workspace root before writing, so the
 * handoff document lists files as paths relative to `cwd` — readable on any
 * machine, not just the one that generated it. Only workspace-internal
 * paths are kept: system dirs, /tmp, the harness home, and other projects
 * are dropped as machine-specific noise.
 *
 * Conversation extraction follows the handoff skill: summarize the CURRENT
 * conversation so a FRESH agent can continue THIS work — not merely the
 * latest turns. User messages keep their full text (original goal, later
 * redirects). Assistant messages are grouped per turn (turn/start
 * boundaries) and only the LAST assistant message of each turn contributes
 * its text blocks — with reasoning-model traces, earlier steps contain
 * thinking, so taking the final message avoids leaking chain-of-thought.
 * When the session is long, the LLM transcript keeps the opening goal/plan
 * and the latest status, preferring user messages; omitted middle assistant
 * turns are assumed to live in referenced artifacts (specs/plans/ADRs).
 * Optional `focus` (skill arguments) is treated as the next session's
 * concentration, not as a replacement for the original goal.
 */
import { execFile } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import z from '@deepseek-ai/schemastery'
import { makeT, resolveLang } from './i18n.js'

export const name = 'dsh-handoff-button'

export const inject = ['webServer']

/**
 * Settings, as the Plugins page sees them. Every key is optional; a missing
 * key means "use the default".
 */
export const Config = z.object({
  language: z.union([z.const('en'), z.const('zh')]).volatile()
    .description('Document language: en (default) or zh.'),
  maxRows: z.number().min(4).max(200).volatile()
    .description('Max transcript rows sent to the summarizer. Default 24.'),
  wordCap: z.number().min(100).max(5000).volatile()
    .description('Target word cap for the generated document. Default 500.'),
  llmTimeoutMs: z.number().min(5000).max(600000).volatile()
    .description('Timeout for the summary LLM call, then one retry, then heuristic fallback. Default 60000.'),
})

const DEFAULTS = { language: 'en', maxRows: 24, wordCap: 500, llmTimeoutMs: 60000 }

/** Plain values of a config whose live fields may be Volatile references. */
function snapshotConfig(config) {
  const out = {}
  for (const [k, dflt] of Object.entries(DEFAULTS)) {
    let v = config ? config[k] : undefined
    if (v && typeof v === 'object' && typeof v.get === 'function') {
      try { v = v.get() } catch { v = undefined }
    }
    out[k] = v === undefined || v === null ? dflt : v
  }
  return out
}

/** Absolute path of this package directory (location of the icon asset). */
const PACKAGE_DIR = dirname(fileURLToPath(import.meta.url))

export function apply(ctx, config = {}) {
  const opts = snapshotConfig(config)
  // Serves the button icon (assets/write.png) as a same-origin HTTP resource,
  // so the client bundle can render it via CSS mask without any base64 blob.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/handoff/icon',
    handler: async (req, res) => {
      try {
        const bytes = await readFile(join(PACKAGE_DIR, 'assets', 'write.png'))
        res.writeHead(200, {
          'content-type': 'image/png',
          'cache-control': 'public, max-age=86400',
        })
        res.end(bytes)
      } catch (err) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('icon not found')
      }
    },
  }))
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/handoff/write',
    handler: async (req, res) => {
      let result
      try {
        const raw = await readBody(req)
        const args = JSON.parse(raw || '{}')
        result = await writeHandoff(ctx, args, opts)
      } catch (err) {
        console.error('[dsh-handoff-button] request failed:', err)
        result = { ok: false, error: String((err && err.message) || err) }
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(result))
    },
  }))
  // Read-only route: serves a generated handoff file. Kept as a fallback
  // inspector; the client opens files through session.openWorkspacePath.
  // `path` must be a bare handoff/xxx.md relative path; `sessionId` selects
  // the workspace (cwd).
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/handoff/read',
    handler: async (req, res) => {
      let status = 500
      let body = ''
      let contentType = 'application/json; charset=utf-8'
      const t = makeT(snapshotConfig(config).language)
      try {
        const url = new URL(req.url || '/', 'http://localhost')
        const sessionId = url.searchParams.get('sessionId') || ''
        const rel = url.searchParams.get('path') || ''
        if (!/^handoff\/[^/]+\.md$/.test(rel)) {
          status = 400
          body = JSON.stringify({ ok: false, error: t('errBadPath') })
        } else {
          const cwd = await resolveWorkspaceCwd(ctx, sessionId)
          if (!cwd) throw new Error(t('errNoCwd'))
          const fs = ctx.get('fs')
          if (!fs) throw new Error(t('errNoFs'))
          const target = await fs.resolve(rel, { cwd })
          const text = await fs.readText(target)
          status = 200
          contentType = 'text/markdown; charset=utf-8'
          body = text
        }
      } catch (err) {
        status = 500
        body = JSON.stringify({ ok: false, error: String((err && err.message) || err) })
      }
      res.writeHead(status, { 'content-type': contentType })
      res.end(body)
    },
  }))
}

/** Resolve the workspace root (cwd) for a session, mirroring writeHandoff. */
async function resolveWorkspaceCwd(ctx, sessionId) {
  const sessionQuery = ctx.get('sessionQuery')
  const sandboxPolicy = ctx.get('sandboxPolicy')
  let cwd = ''
  let events = []
  if (sessionQuery) {
    try {
      const log = await sessionQuery.readSession(sessionId)
      const header = log && log.session
      if (header && typeof header.cwd === 'string' && header.cwd) cwd = header.cwd
      if (log && Array.isArray(log.events)) events = log.events
    } catch (err) { console.error('[dsh-handoff-button] readSession failed:', err) }
  }
  if (!cwd) {
    for (const ev of events) {
      if (!ev || ev.type !== 'request/header' || !ev.data) continue
      const d = ev.data
      const candidate = typeof d.cwd === 'string' && d.cwd
        ? d.cwd
        : (d.header && typeof d.header.cwd === 'string' && d.header.cwd ? d.header.cwd : '')
      if (candidate) { cwd = candidate; break }
    }
  }
  if (!cwd && sandboxPolicy && typeof sandboxPolicy.workspaceRoot === 'string') cwd = sandboxPolicy.workspaceRoot
  return cwd
}

/** Read the session event list (best-effort). */
async function readSessionEvents(ctx, sessionId) {
  const sessionQuery = ctx.get('sessionQuery')
  if (!sessionQuery) return []
  try {
    const log = await sessionQuery.readSession(sessionId)
    return log && Array.isArray(log.events) ? log.events : []
  } catch (err) {
    console.error('[dsh-handoff-button] readSession failed:', err)
    return []
  }
}

export async function writeHandoff(ctx, args, config) {
  const opts = snapshotConfig(config || {})
  const t = makeT(opts.language)
  const sessionId = args && typeof args.sessionId === 'string' ? args.sessionId : null
  if (!sessionId) return { ok: false, error: t('errNoSessionId') }

  const sessionQuery = ctx.get('sessionQuery')
  const fs = ctx.get('fs')
  if (!sessionQuery) return { ok: false, error: t('errNoSessionQuery') }
  if (!fs) return { ok: false, error: t('errNoFs') }

  // 1. Session title.
  let title = ''
  try {
    const snap = await sessionQuery.readTitle(sessionId)
    if (snap && typeof snap.title === 'string') title = snap.title.trim()
  } catch (err) { console.error('[dsh-handoff-button] readTitle failed:', err) }
  if (!title) title = 'untitled'

  // 2. Session log + workspace root (cwd).
  const cwd = await resolveWorkspaceCwd(ctx, sessionId)
  if (!cwd) return { ok: false, error: t('errNoCwd') }
  const events = await readSessionEvents(ctx, sessionId)

  // 3. Extract per-turn rows (user messages + final assistant reply per turn)
  //    and tool-derived references. Optional `focus` is the skill argument:
  //    what the next session should concentrate on.
  const rows = extractRows(events, t)
  const { refs, skills } = extractReferences(events)
  const relRefs = relativizeRefs(cwd, refs)
  const focus = readFocus(args, t)
  const git = await gitSnapshot(cwd)

  // 4. Summarize the whole job (original goal + current state), not just the
  //    last few turns. LLM first (timeout + one retry); heuristic digest as
  //    fallback.
  const selected = selectTranscriptRows(rows, { maxRows: opts.maxRows, t })
  const transcript = buildTranscript(selected, t)
  let body
  let mode = 'fallback'
  let llmNote = ''
  try {
    body = await summarizeWithLlm(ctx, sessionId, { title, cwd, transcript, refs: relRefs, skills, focus, git, lang: opts.language, wordCap: opts.wordCap, timeoutMs: opts.llmTimeoutMs }, t)
    mode = 'llm'
  } catch (err) {
    llmNote = String((err && err.message) || err)
    console.error('[dsh-handoff-button] LLM summary failed, using heuristic digest:', err)
    body = heuristicSummary(title, rows, skills, focus, t)
  }

  // 5. Compose the document.
  const now = new Date()
  const stamp = fmtStamp(now)
  const safeTitle = sanitize(title)
  const filename = 'handoff-' + stamp + '-' + safeTitle + '.md'
  const rel = 'handoff/' + filename
  const content = composeDocument({ title, sessionId, cwd, rel, body, refs: relRefs, mode, llmNote, focus, git, t })

  // 6. Write into the session workspace. Pin the sandbox root to THAT cwd —
  //    never the host fallback from resolve()-without-session.
  const target = await fs.resolve(rel, { cwd })
  const policy = handoffWritePolicy(cwd)
  try {
    await fs.writeText(target, content, undefined, undefined, policy)
  } catch (err) {
    if (!isSandboxDenied(err)) throw err
    // Trusted UI write. Approval-never cannot escalate; write the same path
    // through the host process so the click still produces a file.
    console.error('[dsh-handoff-button] sandboxed write denied, falling back to host fs:', err)
    const dest = join(cwd, rel)
    await mkdir(dirname(dest), { recursive: true })
    await writeFile(dest, content, 'utf8')
  }

  return { ok: true, filename, rel, path: join(cwd, rel), mode, llmNote }
}

/**
 * Per-call fs policy for a user-clicked handoff write.
 *
 * `sandboxPolicy.resolve()` without a session stamps the HOST fallback
 * workspaceRoot. That root is typically a different directory than this
 * conversation's cwd, so a workspace-write fence denies the handoff file
 * with `file access denied under workspace-write mode`.
 *
 * @param cwd - the session workspace root the document is written under.
 * @param standing - optional already-resolved standing policy (mode only).
 * @returns a policy whose workspaceRoot is `cwd`.
 */
export function handoffWritePolicy(cwd, standing) {
  const workspaceRoot = resolve(cwd)
  if (standing && standing.mode === 'danger-full-access') {
    return { mode: 'danger-full-access', workspaceRoot }
  }
  return { mode: 'workspace-write', workspaceRoot }
}

function isSandboxDenied(err) {
  if (!err) return false
  if (err.code === 'FS_SANDBOX_DENIED') return true
  return /file access denied under/i.test(String(err.message || err))
}

/* ------------------------------------------------------------------ *
 * Row extraction: per turn, keep user messages and the LAST assistant  *
 * message's text blocks (reasoning/tool-call blocks are skipped).     *
 * Row kinds are language-independent data keys; t() is display-only.  *
 * ------------------------------------------------------------------ */

export function extractRows(events, t = makeT('en')) {
  const rows = []
  let pending = null // last assistant message of the current turn
  const flush = () => {
    if (pending) {
      rows.push(pending)
      pending = null
    }
  }
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue
    if (ev.type === 'turn/start') {
      flush()
    } else if (ev.type === 'user/message') {
      flush()
      const text = redact(extractText(ev.data))
      if (text) rows.push({ kind: 'user', text, time: fmtTime(ev.time) })
    } else if (ev.type === 'assistant/message') {
      const m = ev.data && ev.data.message
      const text = redact(extractText(m))
      if (!text) continue
      const src = m && m.source
      const model = src && typeof src.provider === 'string' ? src.provider + '/' + (typeof src.model === 'string' ? src.model : '') : ''
      pending = { kind: 'assistant', text, time: fmtTime(ev.time), model } // later steps overwrite
    }
  }
  flush()
  return rows
}

/**
 * Pick rows so a fresh agent can continue the WHOLE job, not just the tail.
 *
 * User messages carry the original goal and later redirects — keep them
 * preferentially. Assistant messages keep the opening plan and the latest
 * status; middle assistant turns are assumed to live in referenced artifacts.
 * Gaps become an explicit omission marker so the summarizer does not invent
 * the skipped work.
 *
 * @param rows - extractRows() output, chronological.
 * @param options.maxRows - max content rows (omission markers extra). Default 24.
 * @param options.t - translation function (omission marker text).
 */
export function selectTranscriptRows(rows, options) {
  const t = (options && options.t) || makeT('en')
  const maxRows = options && Number.isFinite(options.maxRows) && options.maxRows > 0
    ? Math.floor(options.maxRows)
    : 24
  if (!Array.isArray(rows) || rows.length === 0) return []
  if (rows.length <= maxRows) return rows.slice()

  const userIdx = []
  const otherIdx = []
  for (let i = 0; i < rows.length; i++) {
    if (rows[i] && rows[i].kind === 'user') userIdx.push(i)
    else otherIdx.push(i)
  }

  const chosen = new Set()
  // Original goal.
  if (userIdx.length) chosen.add(userIdx[0])
  else chosen.add(0)
  // Current state.
  chosen.add(rows.length - 1)
  // Opening plan (first assistant / non-user), if distinct.
  if (otherIdx.length) chosen.add(otherIdx[0])

  // Remaining user messages from the tail (latest redirects first).
  for (let k = userIdx.length - 1; k >= 0; k--) {
    if (chosen.size >= maxRows) break
    chosen.add(userIdx[k])
  }
  // Remaining other messages from the tail (latest status first).
  for (let k = otherIdx.length - 1; k >= 0; k--) {
    if (chosen.size >= maxRows) break
    chosen.add(otherIdx[k])
  }

  const ordered = [...chosen].sort((a, b) => a - b)
  return stitchWithOmissions(rows, ordered, t)
}

function stitchWithOmissions(rows, indices, t) {
  const out = []
  let prev = -1
  for (const i of indices) {
    // A one-row hole is usually the assistant reply between two kept user
    // messages — not worth a marker. Larger holes are the omitted middle.
    if (prev >= 0 && i - prev > 2) {
      out.push({
        kind: 'omitted',
        text: t('omittedNote', i - prev - 1),
      })
    }
    out.push(rows[i])
    prev = i
  }
  return out
}

/* ------------------------------------------------------------------ *
 * LLM summarization (dependency-free: hand-rolled message + chunks).  *
 * ------------------------------------------------------------------ */

export function buildLlmUserText({ title, cwd, transcript, refs, skills, focus, git }) {
  const lines = []
  lines.push('Session title: ' + title)
  lines.push('Workspace: ' + cwd)
  if (focus) {
    lines.push('Next session focus (treat as what the continuation should concentrate on): ' + focus)
  }
  if (git) {
    lines.push('')
    lines.push('Repository state at handoff time (verify live state before acting on it):')
    lines.push('- branch: ' + (git.branch || '(unknown)'))
    lines.push('- ' + git.dirty + ' uncommitted file(s)')
    if (git.log && git.log.length) {
      lines.push('- last commits:')
      for (const c of git.log) lines.push('  - ' + c)
    }
  }
  lines.push('')
  lines.push('Artifacts already on disk (reference by relative path or URL; do not quote or restate them):')
  if (refs && refs.length) {
    for (const r of refs) lines.push('- ' + r)
  } else {
    lines.push('- (none extracted)')
  }
  lines.push('')
  lines.push('Skills already used in this session (hint for Suggested Skills; suggest what the NEXT agent should load):')
  if (skills && skills.length) {
    for (const s of skills) lines.push('- ' + s)
  } else {
    lines.push('- (none)')
  }
  lines.push('')
  lines.push('Conversation transcript (text only). Opening goal/plan and latest turns are included; middle assistant turns may be omitted when they should already live in the artifacts above. Do not invent omitted work.')
  lines.push(transcript)
  return lines.join('\n')
}

function systemPrompt(t, lang, wordCap) {
  const langName = lang === 'zh' ? 'Chinese (中文)' : 'English'
  return [
    'You are writing a handoff document so a fresh AI agent with no prior context can continue the current work.',
    'Write a markdown document containing exactly these sections:',
    '## Status',
    '## Goal',
    '## Progress',
    '## Decisions & Rejected Approaches',
    '## Failed Attempts & Open Questions',
    '## Next Steps',
    '## Suggested Skills',
    'Rules:',
    '- Status: one short line (in progress / blocked / done, with a reason). State verification status explicitly: what is tested/verified vs. assumed.',
    '- Goal: the original objective and any explicit later restatements or constraints. Take this from the start of the conversation; do not replace it with a merely recent sub-task unless the user clearly changed the goal.',
    '- Progress: a COMPACT summary of what was done, decided, and the current state. Never paste raw conversation text — summarize it. Keep exact file paths, commands, flags, and error strings that the next agent needs; they are the specifics summaries usually lose.',
    '- Decisions & Rejected Approaches: list every decision made, what was rejected instead, and WHY. The reason is more important than the decision: the next agent must not re-try rejected approaches.',
    '- Failed Attempts & Open Questions: what was tried and failed (with what was learned), and unresolved questions or commitments the session promised but never finished ("let me check X" where nothing after ever checked X).',
    '- Next Steps: concrete ordered actions for the continuation agent.',
    '- Suggested Skills: 2-5 skills the next agent should load with the skill tool, or "none" if not needed. Include already-used skills when they are still relevant.',
    '- Do not duplicate content already captured in files or other artifacts (specs, plans, ADRs, issues, commits, diffs). Reference them by relative path or URL instead of quoting.',
    '- The transcript may omit middle assistant turns. Treat omitted turns as recorded in the listed artifacts. Do not invent work that is not in the transcript or artifact list.',
    '- If a Next session focus is provided, treat it as what the next session should concentrate on: keep the overall Goal accurate, and bias Next Steps toward that focus.',
    '- Redact any sensitive information: API keys, passwords, tokens, personally identifiable information.',
    '- Write the document in ' + langName + '.',
    '- Keep the whole document under ' + wordCap + ' words.',
  ].join('\n')
}

async function summarizeWithLlm(ctx, sessionId, data, t) {
  const { title, cwd, transcript, refs, skills, focus, git, lang, wordCap, timeoutMs } = data
  const llm = ctx.get('llm')
  const modelService = ctx.get('agentDefaultModel')
  if (!llm || !modelService) throw new Error(t('errNoLlm'))
  const selection = modelService.currentSelection()
  if (!selection || typeof selection.provider !== 'string' || typeof selection.model !== 'string') {
    throw new Error(t('errNoModel'))
  }

  const system = systemPrompt(t, lang, wordCap)
  const userText = buildLlmUserText({ title, cwd, transcript, refs, skills, focus, git })
  const options = {
    provider: selection.provider,
    model: selection.model,
    messages: [{
      id: 'handoff-llm-' + Date.now() + '-' + Math.random().toString(36).slice(2),
      role: 'user',
      content: [{ type: 'text', text: userText }],
      source: { kind: 'plugin', plugin: 'dsh-handoff-button' },
    }],
    system,
    maxTokens: 4096,
    sessionId,
    purpose: 'handoff',
  }

  // One retry, each attempt bounded by a timeout. A hung model must not
  // freeze the button in `busy` forever.
  let lastErr = null
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await streamToText(llm, options, timeoutMs)
    } catch (err) {
      lastErr = err
      console.error('[dsh-handoff-button] LLM attempt ' + (attempt + 1) + ' failed:', err)
    }
  }
  throw lastErr || new Error(t('errLlmEmpty'))
}

async function streamToText(llm, options, timeoutMs) {
  const consume = (async () => {
    let text = ''
    let finishKind = null
    let finishFailure = null
    for await (const chunk of llm.stream(options)) {
      if (chunk.type === 'text-delta') text += chunk.text
      else if (chunk.type === 'finish' && chunk.reason) {
        finishKind = chunk.reason.kind
        finishFailure = chunk.reason.failure || null
      }
    }
    if (finishKind === 'error' || finishKind === 'aborted') {
      const detail = finishFailure && (finishFailure.message || finishFailure.code)
      throw new Error('LLM call failed: ' + finishKind + (detail ? ' — ' + detail : ''))
    }
    const trimmed = text.trim()
    if (!trimmed) throw new Error('LLM produced no text')
    // Strip accidental code fences around the body.
    return trimmed.replace(/^```(?:markdown)?\s*/i, '').replace(/\s*```$/, '')
  })()
  if (!timeoutMs || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return consume
  let timer
  try {
    return await Promise.race([
      consume,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('LLM call timed out after ' + timeoutMs + 'ms')), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/* ------------------------------------------------------------------ *
 * Heuristic fallback digest (no model available).                     *
 * ------------------------------------------------------------------ */

function heuristicSummary(title, rows, skills, focus, t) {
  const firstUser = rows.find((row) => row && row.kind === 'user')
  const selected = selectTranscriptRows(rows, { maxRows: 12, t })
  const lines = []
  lines.push('## Status')
  lines.push('')
  lines.push(t('fallbackStatus'))
  lines.push('')
  lines.push('## Goal')
  lines.push('')
  lines.push('- ' + title)
  if (firstUser) lines.push('- ' + clamp(firstUser.text, 400, t))
  if (focus) lines.push(t('fallbackFocusGoal') + focus)
  lines.push('')
  lines.push('## Progress')
  lines.push('')
  for (const row of selected) {
    lines.push('### ' + roleLabel(row.kind, t) + (row.model ? ' (' + row.model + ')' : '') + (row.time ? ' · ' + row.time : ''))
    lines.push('')
    lines.push(clamp(row.text, 240, t))
    lines.push('')
  }
  lines.push('## Decisions & Rejected Approaches')
  lines.push('')
  lines.push('- ' + t('none'))
  lines.push('')
  lines.push('## Failed Attempts & Open Questions')
  lines.push('')
  lines.push('- ' + t('none'))
  lines.push('')
  lines.push('## Next Steps')
  lines.push('')
  if (focus) {
    lines.push(t('fallbackContinueFocus') + focus)
    lines.push('- ' + t('fallbackContinue').slice(2))
  } else {
    lines.push('- ' + t('fallbackContinue'))
  }
  lines.push('')
  lines.push('## Suggested Skills')
  lines.push('')
  if (skills && skills.length > 0) {
    for (const s of skills) lines.push('- ' + s)
  } else {
    lines.push('- ' + t('none'))
  }
  return lines.join('\n')
}

function roleLabel(kind, t) {
  if (kind === 'user') return t('role.user')
  if (kind === 'assistant') return t('role.assistant')
  return t('role.omitted')
}

export function buildTranscript(rows, t = makeT('en')) {
  // The FIRST user message is the original goal: never truncate it.
  const firstUserIdx = rows.findIndex((r) => r && r.kind === 'user')
  const parts = []
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    parts.push('### ' + roleLabel(row.kind, t) + (row.model ? ' (' + row.model + ')' : '') + (row.time ? ' · ' + row.time : ''))
    const max = row.kind === 'user' ? 2000 : row.kind === 'omitted' ? 200 : 800
    parts.push(i === firstUserIdx ? row.text : clamp(row.text, max, t))
  }
  return parts.join('\n\n')
}

/* ------------------------------------------------------------------ *
 * References: paths touched by tools + skills actually used.          *
 * ------------------------------------------------------------------ */

/** System / transient prefixes that are never project references. */
const NON_PROJECT_PREFIXES = [
  '/usr', '/opt', '/Applications', '/System', '/bin', '/sbin',
  '/Library', '/private', '/etc', '/var', '/dev', '/tmp',
]

/** Probe / temp file names that are never references (e.g. .write-test). */
const NOISE_PATH_RE = /(^|[\\/])(\.write-test|\.probe-test|_tmp_|\.tmp)([\\/]|$)/

/** PATH-style entries that are never references. */
const NOISE_PATH_SEGMENTS = ['node_modules/.bin', '/bin/', '/sbin/']

function isNoisePath(v) {
  if (typeof v !== 'string' || !v) return true
  for (const prefix of NON_PROJECT_PREFIXES) {
    if (v === prefix || v.startsWith(prefix + '/')) return true
  }
  if (NOISE_PATH_RE.test(v)) return true
  for (const segment of NOISE_PATH_SEGMENTS) {
    if (v.includes(segment)) return true
  }
  return false
}

function extractReferences(events) {
  const refs = new Set()
  const skills = new Set()
  const pathKeys = ['path', 'file_path', 'target']
  for (const ev of events) {
    if (!ev || ev.type !== 'tool/call' || !ev.data) continue
    const name = ev.data.name
    let args = {}
    try { args = JSON.parse(typeof ev.data.arguments === 'string' ? ev.data.arguments : '{}') } catch { /* ignore */ }
    if (name === 'skill') {
      if (typeof args.name === 'string' && args.name) skills.add(args.name)
      continue
    }
    for (const k of pathKeys) {
      const v = args[k]
      if (typeof v === 'string' && v && looksLikePath(v) && !isNoisePath(v)) refs.add(v)
    }
    if (typeof args.workdir === 'string' && args.workdir && !isNoisePath(args.workdir)) refs.add(args.workdir)
    if (name === 'bash' && typeof args.command === 'string') {
      for (const m of args.command.matchAll(/(?:^|\s)((?:\/[\w.\-]+){2,}|\.\.?\/[\w.\-/]+|\/[\w.\-/]+\.[\w]+)/g)) {
        const p = m[1].trim()
        if (looksLikePath(p) && !isNoisePath(p)) refs.add(p)
      }
    }
  }
  return { refs: [...refs].slice(0, 30), skills: [...skills].slice(0, 15) }
}

function looksLikePath(v) {
  if (!v.includes('/')) return false
  if (/^https?:\/\//i.test(v)) return false
  if (/^www\./i.test(v)) return false
  if (/^[a-z0-9-]+(\.[a-z]{2,})+\//i.test(v)) return false
  return true
}

/**
 * Rebase references onto the workspace root so the handoff document stays
 * meaningful across machines. Only paths INSIDE the workspace are kept —
 * they become relative to `cwd`, the same root the next agent will open.
 * Everything outside the workspace (system dirs, /tmp, the harness home,
 * other projects) is dropped: it has no shared anchor and is pure noise
 * for a handoff reader. Deduplicates after rebasing — the same file may be
 * touched both as an absolute path and as a `./`-relative one.
 * @param cwd - the workspace root the document is written under.
 * @param refs - raw references extracted from tool calls.
 * @returns workspace-internal references as cwd-relative paths.
 */
function relativizeRefs(cwd, refs) {
  if (!refs || refs.length === 0) return refs
  const root = (cwd || '').replace(/[\\/]+$/, '')
  const seen = new Set()
  const out = []
  for (const ref of refs) {
    if (isNoisePath(ref)) continue
    let display
    if (root && isAbsolute(ref)) {
      const rel = relative(root, ref)
      // Keep only paths inside the workspace: rel is plain, does not escape with ..
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue
      display = rel.split(sep).join('/')
    } else if (ref.startsWith('..')) {
      continue // relative path escaping the workspace — no shared anchor
    } else {
      display = ref
    }
    if (display === '.' || display === '') continue
    if (seen.has(display)) continue
    seen.add(display)
    out.push(display)
  }
  return out
}

/* ------------------------------------------------------------------ *
 * Live repository state (best-effort, at write time).                 *
 * ------------------------------------------------------------------ */

const execFileAsync = promisify(execFile)

/**
 * Snapshot branch / dirty count / last commits for the workspace, so the
 * handoff carries the repo state at write time instead of going stale
 * immediately. Returns null outside a git repo or on any failure — the
 * handoff never fails because of this.
 */
export async function gitSnapshot(cwd, timeoutMs = 2500) {
  try {
    const run = (args) => execFileAsync('git', args, {
      cwd, timeout: timeoutMs, maxBuffer: 64 * 1024, windowsHide: true,
    }).then((r) => String(r.stdout || '').trim())
    const inside = await run(['rev-parse', '--is-inside-work-tree']).catch(() => '')
    if (inside !== 'true') return null
    const [branch, status, log] = await Promise.all([
      run(['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => ''),
      run(['status', '--porcelain']).catch(() => ''),
      run(['log', '--oneline', '-5']).catch(() => ''),
    ])
    const dirty = status ? status.split('\n').filter(Boolean).length : 0
    return { branch, dirty, log: log ? log.split('\n') : [] }
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ *
 * Document composition.                                               *
 * ------------------------------------------------------------------ */

function composeDocument({ title, sessionId, cwd, rel, body, refs, mode, llmNote, focus, git, t }) {
  const lines = []
  lines.push('# ' + t('docTitle') + ': ' + title)
  lines.push('')
  lines.push(t('generatedBy', mode))
  lines.push('> ' + t('generatedAt') + ': ' + new Date().toISOString())
  lines.push('> ' + t('session') + ': ' + sessionId)
  if (focus) lines.push('> ' + t('focusLabel') + ': ' + focus)
  lines.push(t('staleness'))
  lines.push('')
  lines.push(body)
  lines.push('')
  if (git) {
    lines.push('## ' + t('repoState'))
    lines.push('')
    lines.push('- ' + t('repoBranch') + ': ' + (git.branch || '(unknown)'))
    lines.push('- ' + t('repoDirty', git.dirty))
    if (git.log && git.log.length) {
      lines.push('- ' + t('repoCommits') + ':')
      for (const c of git.log) lines.push('  - `' + c + '`')
    }
    lines.push('')
  }
  lines.push('## ' + t('references'))
  lines.push('')
  lines.push('- ' + t('workspaceRoot') + ': ' + cwd + ' ' + t('relativeNote'))
  lines.push('- ' + t('thisFile') + ': ' + rel)
  for (const r of refs) lines.push('- ' + r)
  lines.push('')
  lines.push('---')
  lines.push('')
  lines.push(t('redactedNote'))
  if (llmNote) lines.push(t('llmFailureNote', llmNote.replace(/-->/g, '→')))
  return lines.join('\n')
}

/* ------------------------------------------------------------------ *
 * Utilities.                                                          *
 * ------------------------------------------------------------------ */

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function extractText(message) {
  if (!message || !Array.isArray(message.content)) return ''
  const parts = []
  for (const block of message.content) {
    if (!block || typeof block !== 'object') continue
    // Only real text blocks: skip reasoning / tool-call / image content.
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) parts.push(block.text)
  }
  return parts.join('\n').trim()
}

/**
 * Redact common secret shapes before anything is written or sent. Order:
 * most specific first so generic patterns cannot eat the markers.
 */
export function redact(text) {
  return String(text == null ? '' : text)
    // PEM private keys (block, before anything else can break it up).
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED-PRIVATE-KEY]')
    // JWTs (three base64url segments).
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED-JWT]')
    // Known token prefixes.
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, 'sk-***')
    .replace(/\b(sk|proj)-proj-[A-Za-z0-9_-]{8,}\b/g, '$1-***')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, 'github_pat_***')
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, 'gh***_***')
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, 'xox***')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, 'AKIA***')
    // DB / broker connection strings with embedded credentials.
    .replace(/\b(?:postgresql|postgres|mysql|mongodb(?:\+srv)?|redis|amqps?|mssql):\/\/[^\s'"]+/gi, '[REDACTED-CONNSTRING]')
    // Key/value forms.
    .replace(/(api[_-]?key|apikey)\s*[:=]\s*(['"]?)[^\s'"]{8,}\2/gi, '$1: ***')
    .replace(/(password|passwd|secret|bearer\s+token)\s*[:=]\s*(['"]?)[^\s'"]{8,}\2/gi, '$1: ***')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{12,}/g, 'Bearer ***')
}

/** Skill argument: what the next session should concentrate on. */
function readFocus(args, t) {
  if (!args || typeof args.focus !== 'string') return ''
  const trimmed = redact(args.focus.trim())
  if (!trimmed) return ''
  return trimmed.length > 500 ? trimmed.slice(0, 500) + '…' : trimmed
}

function clamp(text, max, t = makeT('en')) {
  return text.length > max ? text.slice(0, max) + t('truncated') : text
}

function fmtTime(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return ''
  const d = new Date(ms)
  return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes())
}

function fmtStamp(d) {
  return '' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds())
}

function pad(n) { return String(n).padStart(2, '0') }

function sanitize(s) {
  let out = String(s)
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.\s]+$/, '')
  out = out.slice(0, 60)
  return out || 'untitled'
}
