# Codex Bridge Delegation Rules

Local Codex CLI is connected through the `agy-codex-bridge` MCP server (`codex_exec`, `codex_resume`, `codex_review`, `codex_wait`), inheriting the user's `~/.codex/config.toml` model and reasoning effort unless overridden via environment variables or tool parameters. Activate the `codex-collab` skill before invoking any `agy-codex-bridge` tool.

Long-running Codex tasks automatically return `status: running` with a `run_id` after ~120s without stopping Codex; call `codex_wait` with that `run_id` until completion instead of lowering `timeout_sec`, interrupting the run, or downgrading `reasoning_effort`.

## When to Delegate to Codex

Delegate to Codex in these three situations:

1. **Explicit request**: The user asks to use Codex to implement, debug, review, or provide a second opinion.
2. **Cross-model code review**: After completing a substantial multi-file change or risky refactor in a Git repository, run `codex_review` (read-only) for an independent review before concluding.
3. **Stuck debugging or second opinion**: After two failed root-cause attempts, or on tricky concurrency, architecture, or performance issues, run `codex_exec` with `sandbox: "read-only"` for an independent diagnosis.

## When to Handle Directly in Antigravity

Handle simple Q&A, small targeted edits, quick repository lookups, and tasks requiring Antigravity's browser or other MCP tools directly without calling Codex.

## Post-Task & Review Verification

- **Write tasks**: After any `codex_exec` write task, inspect `git status` and `git diff` and run relevant tests or checks yourself before reporting completion. Send follow-up fixes to the same Codex thread via `codex_resume` with its returned `session_id`.
- **Code reviews & diagnoses**: Never apply review suggestions blindly. After every `codex_review` or read-only `codex_exec` diagnosis, run a two-step triage:
  1. **Verify existence & plan impact**: Check actual code, diffs, or runtime evidence to confirm whether each reported issue truly exists; if real, judge whether the suggestion is sound and should update the plan or fix scope.
  2. **Filter over-engineering**: Check whether a suggestion introduces unnecessary complexity or speculative safeguards. Discard clearly over-engineered items (noting why), and raise borderline tradeoffs to the user for confirmation before changing the plan or code.
