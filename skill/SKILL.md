---
name: handoff
description: "Write a session handoff document so a fresh agent chat can continue the work. Use when the user says handoff, wrap up, or wants to continue in a new chat. Produces ~/.dsh/handoffs/<timestamp>-<title>.md and prints a copy-paste resume line."
---

# Handoff

You write the handoff document yourself — no plugin, no extra tool turns.
Trigger: user says "handoff" (optionally with a focus for the next session).

## Steps

1. Silently build a tagged fact inventory before writing anything: `[ask]`
   what the user wanted (+status), `[constraint]` rules the user set,
   `[decision]` choices made WITH the reason + what was rejected instead,
   `[failed]` attempts that failed, `[file]` exact paths touched,
   `[fact]` specifics the next agent needs (error strings, commands, flags).
   Prose loses the fact nobody finds interesting — that is the one the next
   session needs. Never output the inventory; it is scaffolding.
2. If the workspace is a git repo, run `git -C <cwd> status --porcelain | wc -l`
   and `git log --oneline -5` for a live snapshot (skip silently if not a repo).
3. Write `~/.dsh/handoffs/handoff-<YYYYMMDDHHMMSS>-<short-title>.md`
   (global hidden location — NOT in the workspace; create the folder if
   needed). Title slug: lowercase, dashes, ASCII only, max 8 words.
4. Document structure (markdown, exactly these sections):

   ```
   # Handoff: <title>

   > Continuing this handoff? Paste this line into the next agent chat:
   > ```
   > Read <FULL ABSOLUTE PATH> and continue from Next Steps.
   > ```

   ## Status
   One line: what state the work is in. Say what is UNVERIFIED — claims were
   true at generation time; the next agent must verify live state (branches,
   PRs, issues, files) before acting on them.

   ## Goal
   The original request, verbatim where possible. What "done" means.

   ## Progress
   What is finished, with evidence (tests passing, files written, commits).

   ## Decisions & Rejected Approaches
   Each decision WITH its reason and what was rejected instead. This is the
   section summaries usually lose — never skip it.

   ## Failed Attempts & Open Questions
   What was tried and did not work (so the next agent does not retry it),
   plus unresolved questions and any commitments you made but did not keep.

   ## Next Steps
   Ordered, concrete, actionable. If the user gave a focus, put it first.

   ## Suggested Skills
   Skills/plugins the next agent should load for this work (omit if none).

   ## Repository snapshot
   Branch, uncommitted-file count, last five commits (from step 2).

   ## References
   Workspace-relative paths to every file touched (absolute system/tmp paths
   omitted). Max 30.
   ```

5. Redact secrets in the document: API keys, tokens (sk-, ghp_, github_pat_,
   xox-, AKIA), JWTs, private keys, DB connection strings → replace with
   `[REDACTED]`.
6. Keep the whole document under ~600 words. Dense beats complete.

## Final output (required)

After writing the file, reply to the user with exactly:

- one short line: handoff written + file name
- the resume line in a fenced markdown code block, using the FULL absolute
  path:

````
Continue in the next agent chat with:
```
Read ~/.dsh/handoffs/handoff-<ts>-<title>.md and continue from Next Steps.
```
````

If the user gave a focus, append `Focus: <focus>` inside the resume line.
