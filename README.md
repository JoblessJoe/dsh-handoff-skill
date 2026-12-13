# dsh-handoff-button (English fork)

DeepSeek Harness **skill**: say "handoff" in chat (or `/handoff`) and the
model in the conversation writes a session handoff document into the
workspace's `handoff/` directory — no plugin, no extra turn, no blocked
composer. The model's reply ends with a copy-paste resume line (full path,
fenced code block).

Install: copy `skill/SKILL.md` to `~/.dsh/skills/handoff/SKILL.md` (skills
hot-reload). The old plugin form (command + LLM summarizer) is kept in this
repo's history for reference; the skill supersedes it.

This is a fork of [whiteS18/dsh-handoff-button](https://github.com/whiteS18/dsh-handoff-button)
(MIT) with an English default, a language setting, and several content/safety
improvements.

## What changed vs. upstream

- **English by default + language setting.** Upstream hardcoded Chinese
  everywhere (errors, fallback document, tooltips — even as data keys). All
  strings now live in `i18n.js` (EN default, ZH legacy); row-kind data keys
  are language-independent. Set `language: zh` in the plugin settings to get
  the old behavior.
- **Richer document template.** The handoff now asks for
  `Decisions & Rejected Approaches` (with the *why*) and
  `Failed Attempts & Open Questions` (including unkept commitments), plus an
  explicit verification status in `Status`. These are the facts summaries
  usually lose and the next agent pays for.
- **Staleness caveat.** Every document starts with: all claims were true at
  generation time — verify live state (branches, PRs, issues, files) before
  acting on them.
- **Live repository snapshot.** Branch, uncommitted-file count, and last five
  commits are captured at write time (best-effort; skipped outside git).
- **Stronger redaction.** Adds PEM private keys, JWTs, `github_pat_`,
  Slack `xox*` tokens, and DB connection strings on top of the upstream
  patterns.
- **LLM timeout + retry.** The summary call is bounded (default 60 s),
  retried once, then falls back to the heuristic digest — a hung model can
  no longer freeze the button in `busy` forever. The client also bounds the
  request at 120 s.
- **The original goal is never truncated.** The first user message always
  survives into the transcript intact, even in very long sessions.
- **Config schema** (Plugins settings page): `language`, `maxRows`,
  `wordCap`, `llmTimeoutMs` — all optional, defaults shown above.

## Kept from upstream

- Per-turn extraction: only the LAST assistant message of each turn is kept,
  so reasoning traces never leak into the handoff.
- Transcript selection keeps the opening goal/plan and the latest status,
  prefers user messages, and marks omitted middle turns explicitly.
- References are rebased to workspace-relative paths; system/temp paths are
  dropped; cap 30.
- Writes are pinned to the session workspace sandbox, with a host-fs fallback
  for approval-never sessions.
- Alt+click sets a next-session focus; done state reopens the file in-app;
  dependency-free host half (Node built-ins only).

## Install

```sh
# remove the upstream plugin first if installed (same plugin id)
dsh plugin --profile web remove dsh-handoff-button
dsh plugin --profile web add /path/to/this/dir   # or: npm name once published
```

Restart the profile after installing.

## Usage

- `/handoff` → generates `handoff/handoff-{timestamp}-{title}.md` for the
  WHOLE session; the result names the file and shows its path, plus a
  copy-paste resume line with the FULL path:
  `Read /abs/path/handoff/handoff-….md and continue from Next Steps.`
  (The same line is at the top of the document.)
- `/handoff <focus>` → optional next-session focus (max 500 chars, redacted);
  Next Steps bias toward it without replacing the original Goal.
- (The upstream per-message button was removed in this fork.)

## Document structure

`Status` (with verification status) · `Goal` · `Progress` ·
`Decisions & Rejected Approaches` · `Failed Attempts & Open Questions` ·
`Next Steps` · `Suggested Skills`, followed by the repository snapshot and
workspace-relative References.

## Tests

```sh
node --test test/*.test.js
```

## License

MIT (upstream © whiteS18; fork changes © 2026 JoblessJoe)

## Versioning

A local `.git/hooks/pre-commit` hook auto-bumps the patch version on every
commit (same setup as cognitex), so `npm publish` never trails behind
package.json. The hook lives in `.git/hooks` and is never committed.

## Publish plan (npm)

1. Rename to an unscoped unique name (e.g. `dsh-handoff-skill`) — check
   `npm search` first; the old name `dsh-handoff-button` belongs to upstream.
2. Keep `files` minimal (`skill/SKILL.md` + README); install = copy SKILL.md
   to `~/.dsh/skills/handoff/`.
3. `npm publish --access public` (npm index delay ~5 min).
4. No GitHub remote configured — add `origin` + push `english-fork` first if
   you want a public repo; publish can also happen repo-less.
