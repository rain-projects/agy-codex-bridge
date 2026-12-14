---
name: codex-collab
description: >-
  Delegate coding subtasks, cross-model code reviews, or second-opinion debugging
  to the local OpenAI Codex CLI via the agy-codex-bridge MCP tools. Activate when
  the user explicitly asks for Codex, after substantial multi-file changes or
  risky refactors needing independent review, or after two failed root-cause
  attempts on a difficult bug.
---

# Codex Collaboration Workflow

Follow these steps whenever delegating work to Codex via `agy-codex-bridge`.

## 1. Select the Tool and Sandbox Mode

By default, all tools inherit the model and reasoning effort from `~/.codex/config.toml` (or `CODEX_DEFAULT_MODEL` / `CODEX_DEFAULT_REASONING_EFFORT` if configured) unless overridden per call.

- **`codex_review`** (always read-only): Use for reviewing `uncommitted` changes, diffs against a `base` branch, a specific `commit`, or `custom` review instructions.
- **`codex_exec`**: Use for new tasks. Always pass an absolute `cwd`.
  - Use `sandbox: "workspace-write"` (default) for coding, refactoring, and test-writing tasks.
  - Use `sandbox: "read-only"` for bug diagnosis, architecture analysis, or second opinions.
- **`codex_resume`**: Continue an existing Codex thread using the `session_id` returned by `codex_exec`.
- **`codex_wait`**: Whenever `codex_exec`, `codex_resume`, or `codex_review` returns `status: running` with a `run_id` (after ~120s soft-wait), repeatedly call `codex_wait({ run_id })` until `status` is no longer `running`. Never pass short `timeout_sec` values to avoid RPC timeouts, never downgrade `reasoning_effort` just for speed, and never spawn duplicate runs while one is still in progress.

## 2. Write a Self-Contained Brief

Codex has zero access to this conversation history. Include in `prompt`:
- Clear objective and expected output.
- Exact file paths, module boundaries, or scope limits.
- Project constraints, conventions, and what not to touch.
- Exact verification commands Codex should run before finishing (for write tasks).

## 3. Verify Before Reporting

- **Write tasks**: Inspect `git status` and `git diff`, then run the relevant tests, builds, or linters yourself. Use `codex_resume` for substantive follow-up fixes, or fix small polish directly.
- **Reviews and diagnoses**: Triage every finding before updating the plan or code:
  1. **Confirm reality & plan update**: Verify the cited files, symbols, and behavior against the actual codebase. If the issue is real, assess whether the proposed suggestion is appropriate for updating the plan.
  2. **Check for over-engineering**: Reject clearly over-engineered suggestions (state briefly why they were discarded). For borderline or uncertain suggestions, ask the user for manual review before adopting or dropping them.

## 4. Report Concisely

Summarize what Codex produced or found, the checks you ran, and (for reviews) what was verified, adopted into the plan, discarded as over-engineered/false positive, or flagged for user confirmation. Whenever a `codex_*` tool returns `log_file` or `session_id` in its metadata footer, include the `session_id` (if present) and a clickable `file:///` link to `log_file`.
