# agy-codex-bridge

A lightweight, zero-runtime-dependency **Google Antigravity plugin** that connects your local **OpenAI Codex CLI** (`codex exec`, `codex exec resume`, `codex exec review`) via a native **MCP App** — complete with collapsible inline run cards, a Side Pane / Sidebar **Codex Inspector**, non-killing soft-wait (`codex_wait`) for long reasoning runs, real-time streaming Markdown logs, and cross-model delegation rules.

> Works with your existing local Codex CLI login (ChatGPT account or OpenAI API key) — no extra API keys or background daemons required.

---

## Features

- **Zero-dependency Stdio MCP Server** (`scripts/codex-mcp-server.mjs`): Uses Node.js 20+ built-ins only; auto-discovers `codex` across Windows, macOS, and Linux, and inherits your `~/.codex/config.toml` model & reasoning effort by default.
- **No More 180s MCP RPC Timeouts (`codex_wait`)**: Separates the per-call RPC wait window (`wait_sec`, default `120s`) from the hard process timeout (`timeout_sec`, default `1200s`). Long reasoning tasks return `status: running` + `run_id` at 120s **without killing Codex**, and the agent seamlessly continues waiting via UI-less `codex_wait`.
- **Native Antigravity MCP App UI (`ui/inspector.html`)**:
  - **Compact Inline Cards**: Defaults to a sleek single-row summary bar + 2-line preview; expands on click into tabbed **Output** (with lightweight Markdown rendering + raw toggle), **Live Trace** (`reasoning`, `command_execution` exit codes & outputs, `file_change`), and **Input** views.
  - **Side Pane & Sidebar `Codex Inspector`**: Open from the right Side Pane **`+` menu → `Codex Inspector`** or the left sidebar to monitor running jobs live and browse persisted history.
- **Real-Time Streaming Markdown Audit Logs**: Every invocation streams inputs, trace steps, and final outputs to `${PLUGIN_DATA}/logs/YYYY-MM-DD/*.md`, openable in one click from the UI or clickable `file://` links.
- **Cross-Model Delegation Rules & Review Triage**: Includes always-on rules (`rules/AGENTS.md`) and a collaboration skill (`skills/codex-collab/SKILL.md`) for explicit requests, cross-model code review, and second-opinion debugging — plus a mandatory two-step post-review triage (verify existence + filter over-engineering).

---

## Prerequisites

- **Google Antigravity** (with plugin & MCP Apps support)
- **Node.js 20+** on your `PATH`
- **OpenAI Codex CLI** installed and logged in (`codex login status`)

---

## Quick Install (Zero `npm install` Required)

Because the single-file UI (`ui/inspector.html`) is prebuilt and committed, you can install the plugin with a single `git clone` into your global Antigravity plugins directory:

### Windows (PowerShell)

```powershell
git clone https://github.com/rain-projects/agy-codex-bridge.git "$env:USERPROFILE\.gemini\config\plugins\agy-codex-bridge"
```

### macOS / Linux

```bash
git clone https://github.com/rain-projects/agy-codex-bridge.git ~/.gemini/config/plugins/agy-codex-bridge
```

Antigravity discovers new plugins automatically (refresh MCP servers in **MCP Servers** settings or open a new turn if needed).

---

## Available MCP Tools

| Tool | Visibility | Description |
| :--- | :--- | :--- |
| `codex_exec` | Model + App (Inline UI) | Start a new non-interactive Codex task (`workspace-write`, `read-only`, or `danger-full-access`) and return `session_id`, `run_id`, and `log_file`. |
| `codex_resume` | Model + App (Inline UI) | Continue an existing Codex thread by `session_id` (or `"last"`). |
| `codex_review` | Model + App (Inline UI) | Run a strictly read-only code review (`uncommitted`, `base`, `commit`, or `custom`). |
| `codex_wait` | Model only (No extra UI card) | Wait up to `wait_sec` (default `120s`) for an in-progress `run_id` to finish without interrupting Codex. |
| `codex_inspector` | Model + App (`aux_pane` + `global`) | Open the full Codex Inspector history & live monitor dashboard. |
| `codex_app_list_runs` / `codex_app_get_run` | App only (Hidden from LLM) | Used internally by the MCP App UI for live polling and history browsing. |

> **Logging and `ephemeral`:** Setting `ephemeral: true` tells the Codex CLI not to save its session rollout files. It does **not** disable the bridge’s local Markdown logs or JSON run records. Prompts and outputs can still be recorded locally, so do not use `ephemeral` as a no-logging mode.

---

## Configuration (Optional Environment Variables)

By default, `agy-codex-bridge` auto-discovers your `codex` binary and inherits `model` and `model_reasoning_effort` from `~/.codex/config.toml`. You can optionally override any of these in `mcp_config.json` under `mcpServers.agy-codex-bridge.env`:

| Variable | Default | Description |
| :--- | :--- | :--- |
| `CODEX_BIN` | Auto-detected from `PATH` & common install paths | Explicit path to the `codex` / `codex.exe` binary. |
| `CODEX_DEFAULT_MODEL` | *(empty — inherits `~/.codex/config.toml`)* | Default model passed via `-m` when not specified per call. |
| `CODEX_DEFAULT_REASONING_EFFORT` | *(empty — inherits `~/.codex/config.toml`)* | Default reasoning effort (`low`, `medium`, `high`, `xhigh`, `ultra`, `max`). |
| `CODEX_BRIDGE_DATA_DIR` | `${PLUGIN_DATA}` | Directory for streaming Markdown logs (`logs/`) and run index (`runs/`). |
| `CODEX_BRIDGE_UI_HTML` | `${PLUGIN_ROOT}/ui/inspector.html` | Path to the bundled single-file MCP App HTML view. |

> **Windows tip**: If `node` is not visible in the Language Server's default `PATH`, replace `"command": "node"` in `mcp_config.json` with the absolute path to `node.exe`.

---

## Customizing Delegation Rules

Edit `rules/AGENTS.md` and `skills/codex-collab/SKILL.md` to tune when Antigravity delegates to Codex. Out of the box, Codex is triggered in three situations:

1. **Explicit request** — when you ask to delegate, debug, or review with Codex.
2. **Cross-model code review** — read-only `codex_review` after substantial multi-file changes or risky refactors.
3. **Second-opinion debugging** — read-only `codex_exec` after two failed root-cause attempts or on tricky concurrency/architecture tradeoffs.

All review findings go through a two-step triage (verify against real code first, then filter out over-engineering and escalate borderline tradeoffs).

---

## Rebuilding the UI from Source

Only needed if you modify `ui/src/app.mjs` or `ui/src/styles.css`:

```bash
npm install
npm run build:ui
```

This bundles `@modelcontextprotocol/ext-apps` and the UI source with `esbuild` into the single self-contained `ui/inspector.html` (CSP-compliant, zero external CDN dependencies).

---

## License

[MIT](./LICENSE)
