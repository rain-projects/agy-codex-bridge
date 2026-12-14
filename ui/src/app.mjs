import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps/app-with-deps";

const passthroughSchema = {
  "~standard": {
    version: 1,
    vendor: "agy-codex-bridge",
    validate: (value) => ({ value }),
  },
  parse: (value) => value,
  safeParse: (value) => ({ success: true, data: value }),
};

const app = new App(
  { name: "Codex Inspector", version: "1.2.0" },
  {},
  { autoResize: true }
);

const state = {
  mode: "inline", // "inline" | "inspector"
  inlineExpanded: false,
  rawOutput: false,
  toolName: "",
  activeTab: "output", // "output" | "trace" | "input"
  userPinnedTab: false,
  filter: "all", // "all" | "running" | "exec" | "review"
  runs: [],
  selectedRunId: "",
  currentRun: null,
  inputHint: null,
  connected: false,
  receivedHostEvent: false,
  expandedDetails: new Set(),
  inlinePollTimer: null,
  inspectorPollTimer: null,
  elapsedTimer: null,
  inlinePollInFlight: false,
  inspectorPollInFlight: false,
};

const rootEl = document.getElementById("app");
const toastEl = document.getElementById("toast");
let toastTimer = null;

function showToast(message) {
  if (!toastEl) return;
  toastEl.textContent = message;
  toastEl.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.classList.remove("show");
  }, 2200);
}

async function copyText(text, label = "Copied") {
  const value = String(text ?? "");
  try {
    await navigator.clipboard.writeText(value);
    showToast(label);
    return true;
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = value;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      showToast(label);
      return true;
    } catch {
      showToast("Copy failed");
      return false;
    }
  }
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatDuration(ms) {
  const n = Math.max(0, Number(ms) || 0);
  if (n < 1000) return `${n}ms`;
  const totalSec = n / 1000;
  if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
  const min = Math.floor(totalSec / 60);
  const sec = Math.floor(totalSec % 60);
  return `${min}m ${String(sec).padStart(2, "0")}s`;
}

function formatClock(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function basenamePath(p) {
  const norm = String(p || "").replace(/\\/g, "/").replace(/\/+$/, "");
  if (!norm) return "";
  const parts = norm.split("/");
  return parts[parts.length - 1] || norm;
}

function liveDurationMs(run) {
  if (!run) return 0;
  if (run.status === "running" && run.started_at) {
    const start = Date.parse(run.started_at);
    if (Number.isFinite(start)) {
      return Math.max(0, Date.now() - start);
    }
  }
  return run.duration_ms || 0;
}

function formatModelTag(run) {
  const m = (run?.model || "").trim();
  const e = (run?.reasoning_effort || "").trim();
  if (m && e) return `${m} (${e})`;
  if (m) return m;
  if (e) return `default (${e})`;
  return "codex default";
}

function formatCompactCount(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return "";
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(num);
}

function formatUsageDisplay(usage) {
  if (!usage || typeof usage !== "object") return { short: "", full: "" };
  const shortParts = [];
  const fullParts = [];
  if (usage.input_tokens !== undefined) {
    shortParts.push(`${formatCompactCount(usage.input_tokens)} in`);
    fullParts.push(`input: ${Number(usage.input_tokens).toLocaleString()}`);
  }
  if (usage.cached_input_tokens !== undefined) {
    fullParts.push(
      `cached: ${Number(usage.cached_input_tokens).toLocaleString()}`
    );
  }
  if (usage.output_tokens !== undefined) {
    shortParts.push(`${formatCompactCount(usage.output_tokens)} out`);
    fullParts.push(`output: ${Number(usage.output_tokens).toLocaleString()}`);
  }
  return {
    short: shortParts.join(" · "),
    full: fullParts.join(" · "),
  };
}

function stripMarkdownForPreview(text) {
  return String(text || "")
    .replace(/```[\s\S]*?```/g, " [code] ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[*_`~>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function formatInlineMarkdown(escapedLine) {
  const codeTokens = [];
  let s = escapedLine.replace(/`([^`]+)`/g, (_m, code) => {
    const idx = codeTokens.length;
    codeTokens.push(`<code class="md-code">${code}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label, target) => {
    const cleanTarget = target.replace(/^file:\/\/\//i, "");
    const isHttp = /^https?:\/\//i.test(cleanTarget);
    if (isHttp) {
      return `<span class="md-ref" title="${target}">${label}</span>`;
    }
    const base = basenamePath(cleanTarget);
    const chipText = base && base !== label ? `${label} · ${base}` : label;
    return `<span class="md-ref" title="${cleanTarget}">${chipText}</span>`;
  });

  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(
    /\u0000CODE(\d+)\u0000/g,
    (_m, idx) => codeTokens[Number(idx)] || ""
  );
  return s;
}

function renderMarkdownSafe(rawText) {
  const src = String(rawText ?? "").replace(/\r\n/g, "\n");
  const codeBlocks = [];
  const withPlaceholders = src.replace(
    /```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g,
    (_m, _lang, code) => {
      const idx = codeBlocks.length;
      codeBlocks.push(
        `<pre class="md-pre">${escapeHtml(code.replace(/\n$/, ""))}</pre>`
      );
      return `\n\u0000BLOCK${idx}\u0000\n`;
    }
  );

  const lines = withPlaceholders.split("\n");
  const out = [];
  let listTag = null;
  let paraLines = [];

  const flushPara = () => {
    if (paraLines.length > 0) {
      out.push(
        `<p>${paraLines
          .map((l) => formatInlineMarkdown(escapeHtml(l)))
          .join("<br />")}</p>`
      );
      paraLines = [];
    }
  };
  const closeList = () => {
    if (listTag) {
      out.push(`</${listTag}>`);
      listTag = null;
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const blockMatch = trimmed.match(/^\u0000BLOCK(\d+)\u0000$/);
    if (blockMatch) {
      flushPara();
      closeList();
      out.push(codeBlocks[Number(blockMatch[1])] || "");
      continue;
    }
    if (!trimmed) {
      flushPara();
      closeList();
      continue;
    }
    const heading = trimmed.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      flushPara();
      closeList();
      const lvl = Math.min(4, Math.max(2, heading[1].length));
      out.push(
        `<h${lvl}>${formatInlineMarkdown(escapeHtml(heading[2]))}</h${lvl}>`
      );
      continue;
    }
    const ulMatch = trimmed.match(/^[-*]\s+(.*)$/);
    if (ulMatch) {
      flushPara();
      if (listTag !== "ul") {
        closeList();
        listTag = "ul";
        out.push("<ul>");
      }
      out.push(`<li>${formatInlineMarkdown(escapeHtml(ulMatch[1]))}</li>`);
      continue;
    }
    const olMatch = trimmed.match(/^\d+\.\s+(.*)$/);
    if (olMatch) {
      flushPara();
      if (listTag !== "ol") {
        closeList();
        listTag = "ol";
        out.push("<ol>");
      }
      out.push(`<li>${formatInlineMarkdown(escapeHtml(olMatch[1]))}</li>`);
      continue;
    }
    closeList();
    paraLines.push(trimmed);
  }
  flushPara();
  closeList();
  return `<div class="md-body">${out.join("")}</div>`;
}

function applyHostTheme(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

function setMode(mode) {
  state.mode = mode;
  document.body.classList.toggle("mode-inspector", mode === "inspector");
  document.body.classList.toggle("mode-inline", mode !== "inspector");
}

function stopInlinePolling() {
  if (state.inlinePollTimer) {
    clearInterval(state.inlinePollTimer);
    state.inlinePollTimer = null;
  }
  if (state.elapsedTimer) {
    clearInterval(state.elapsedTimer);
    state.elapsedTimer = null;
  }
}

function stopInspectorPolling() {
  if (state.inspectorPollTimer) {
    clearInterval(state.inspectorPollTimer);
    state.inspectorPollTimer = null;
  }
}

function parseServerToolResult(res) {
  if (!res) return null;
  if (res.structuredContent && typeof res.structuredContent === "object") {
    return res.structuredContent;
  }
  const text = res.content?.find((c) => c.type === "text")?.text;
  if (text) {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }
  return null;
}

async function fetchRunDetail(params) {
  if (!state.connected) return null;
  try {
    const res = await app.callServerTool({
      name: "codex_app_get_run",
      arguments: params || {},
    });
    const data = parseServerToolResult(res);
    return data?.run || null;
  } catch {
    return null;
  }
}

async function fetchRunList(limit = 50) {
  if (!state.connected) return [];
  try {
    const res = await app.callServerTool({
      name: "codex_app_list_runs",
      arguments: { limit },
    });
    const data = parseServerToolResult(res);
    return Array.isArray(data?.runs) ? data.runs : [];
  } catch {
    return [];
  }
}

function startInlinePolling() {
  stopInlinePolling();

  state.elapsedTimer = setInterval(() => {
    if (state.mode !== "inline" || state.currentRun?.status !== "running") {
      return;
    }
    const el = document.getElementById("live-duration");
    if (el) {
      el.textContent = formatDuration(liveDurationMs(state.currentRun));
    }
  }, 500);

  const pollOnce = async () => {
    if (state.inlinePollInFlight || !state.connected) return;
    if (state.mode !== "inline") {
      stopInlinePolling();
      return;
    }
    state.inlinePollInFlight = true;
    try {
      const params = state.currentRun?.run_id
        ? { run_id: state.currentRun.run_id }
        : {
            match_cwd: state.inputHint?.cwd || "",
            match_prompt_prefix: state.inputHint?.promptPrefix || "",
          };
      const run = await fetchRunDetail(params);
      if (run) {
        state.currentRun = run;
        if (run.status !== "running" && !state.userPinnedTab) {
          state.activeTab = "output";
        }
        render();
        if (run.status !== "running") {
          stopInlinePolling();
        }
      }
    } finally {
      state.inlinePollInFlight = false;
    }
  };

  setTimeout(pollOnce, 500);
  state.inlinePollTimer = setInterval(pollOnce, 2000);
}

async function refreshInspector(forceFetchDetail = false) {
  if (state.inspectorPollInFlight || !state.connected) return;
  state.inspectorPollInFlight = true;
  try {
    const runs = await fetchRunList(50);
    state.runs = runs;
    if (!state.selectedRunId && runs.length > 0) {
      state.selectedRunId = runs[0].run_id;
      forceFetchDetail = true;
    }
    const selectedSummary = runs.find((r) => r.run_id === state.selectedRunId);
    const shouldLoadDetail =
      forceFetchDetail ||
      !state.currentRun ||
      state.currentRun.run_id !== state.selectedRunId ||
      state.currentRun.status === "running" ||
      selectedSummary?.status === "running";

    if (state.selectedRunId && shouldLoadDetail) {
      const full = await fetchRunDetail({ run_id: state.selectedRunId });
      if (full) {
        state.currentRun = full;
      }
    }
    render();
  } finally {
    state.inspectorPollInFlight = false;
  }
}

function startInspectorPolling() {
  stopInlinePolling();
  stopInspectorPolling();
  state.inspectorPollTimer = setInterval(() => {
    if (state.mode === "inspector") {
      refreshInspector(false);
    }
  }, 2000);
}

async function openMarkdownLog(run) {
  if (!run?.log_file_uri && !run?.log_file) {
    showToast("No log file yet");
    return;
  }
  if (run.log_file_uri) {
    try {
      const res = await app.request(
        {
          method: "com.google.antigravity/toggle-aux-pane",
          params: { tabType: "fileView", uri: run.log_file_uri },
        },
        passthroughSchema
      );
      if (res && !res.isError) {
        showToast("Opened log in Side Pane");
        return;
      }
    } catch {
      // Fall back to copying path on surfaces without side pane.
    }
  }
  await copyText(run.log_file || run.log_file_uri, "Copied log path");
}

function inferToolFromArgs(args) {
  if (state.toolName) return state.toolName;
  if (args && "session_id" in args) return "codex_resume";
  if (args && ("scope" in args || "base" in args || "commit" in args)) {
    return "codex_review";
  }
  return "codex_exec";
}

function buildInputPreview(toolName, args) {
  if (args?.prompt) return String(args.prompt);
  if (toolName === "codex_review") {
    const scope = args?.scope || "uncommitted";
    if (scope === "base")
      return `Built-in codex exec review --base ${args?.base || ""}`;
    if (scope === "commit")
      return `Built-in codex exec review --commit ${args?.commit || ""}`;
    return "Built-in codex exec review --uncommitted";
  }
  return "";
}

function isInspectorToolCall(args) {
  if (state.toolName === "codex_inspector") return true;
  if (!args || typeof args !== "object") return true;
  const keys = Object.keys(args);
  if (keys.length === 0) return true;
  if (keys.length === 1 && keys[0] === "run_id") return true;
  return false;
}

app.onhostcontextchanged = (ctx) => {
  applyHostTheme(ctx);
  if (ctx?.toolInfo?.tool?.name) {
    state.toolName = ctx.toolInfo.tool.name;
  }
};

app.ontoolinput = (params) => {
  state.receivedHostEvent = true;
  const args = params?.arguments || {};

  if (isInspectorToolCall(args)) {
    setMode("inspector");
    if (typeof args.run_id === "string" && args.run_id.trim()) {
      state.selectedRunId = args.run_id.trim();
    }
    render();
    if (state.connected) {
      refreshInspector(true);
      startInspectorPolling();
    }
    return;
  }

  setMode("inline");
  const tool = inferToolFromArgs(args);
  const promptText = buildInputPreview(tool, args);
  state.inputHint = {
    cwd: args.cwd || "",
    promptPrefix: promptText.slice(0, 120),
  };
  if (!state.userPinnedTab) {
    state.activeTab = "trace";
  }
  state.currentRun = {
    run_id: "",
    tool,
    status: "running",
    started_at: new Date().toISOString(),
    finished_at: null,
    duration_ms: 0,
    cwd: args.cwd || "",
    sandbox:
      args.sandbox || (tool === "codex_review" ? "read-only" : "workspace-write"),
    model: args.model || "",
    reasoning_effort: args.reasoning_effort || "",
    session_id: args.session_id || "",
    input_args: args,
    prompt: promptText,
    events: [],
    file_changes: [],
    output: "",
    usage: null,
    exit_code: null,
    errors: [],
    log_file: "",
    log_file_uri: "",
  };
  render();
  if (state.connected) {
    startInlinePolling();
  }
};

app.ontoolresult = (result) => {
  state.receivedHostEvent = true;

  const sc = result?.structuredContent;
  if (sc && sc.view === "inspector") {
    stopInlinePolling();
    setMode("inspector");
    state.runs = Array.isArray(sc.runs) ? sc.runs : [];
    if (sc.selectedRun) {
      state.currentRun = sc.selectedRun;
      state.selectedRunId = sc.selectedRun.run_id || "";
    } else if (state.runs.length > 0 && !state.selectedRunId) {
      state.selectedRunId = state.runs[0].run_id;
    }
    render();
    if (state.connected) {
      startInspectorPolling();
      if (state.selectedRunId && !state.currentRun) {
        refreshInspector(true);
      }
    }
    return;
  }

  setMode("inline");

  if (sc && sc.view === "run" && sc.run) {
    state.currentRun = sc.run;
    if (sc.run.status === "running") {
      render();
      if (state.connected) {
        startInlinePolling();
      }
      return;
    }

    stopInlinePolling();
    if (!state.userPinnedTab) {
      state.activeTab = "output";
    }
    render();
    if (sc.run.truncated && sc.run.run_id && state.connected) {
      fetchRunDetail({ run_id: sc.run.run_id }).then((full) => {
        if (full) {
          state.currentRun = full;
          render();
        }
      });
    }
    return;
  }

  stopInlinePolling();
  if (!state.userPinnedTab) {
    state.activeTab = "output";
  }
  const text = result?.content?.find((c) => c.type === "text")?.text || "";
  const runIdMatch = text.match(/^run_id:\s*(\S+)/m);
  if (runIdMatch && state.connected) {
    fetchRunDetail({ run_id: runIdMatch[1] }).then((full) => {
      if (full) {
        state.currentRun = full;
        if (full.status === "running") {
          startInlinePolling();
        }
        render();
      }
    });
  }
  state.currentRun = {
    ...(state.currentRun || {}),
    tool: state.currentRun?.tool || state.toolName || "codex_exec",
    status: result?.isError ? "error" : "completed",
    output: text,
    errors: result?.isError && text ? [text] : [],
  };
  render();
};

app.ontoolcancelled = (params) => {
  state.receivedHostEvent = true;
  stopInlinePolling();
  if (state.currentRun && state.currentRun.status === "running") {
    state.currentRun = {
      ...state.currentRun,
      status: "error",
      errors: [
        ...(state.currentRun.errors || []),
        params?.reason ? `Cancelled: ${params.reason}` : "Cancelled",
      ],
    };
    render();
  }
};

function renderStatusBadge(run) {
  if (run.status === "running") {
    return `<span class="status-badge status-running"><span class="dot-pulse"></span>Running <span id="live-duration">${escapeHtml(
      formatDuration(liveDurationMs(run))
    )}</span></span>`;
  }
  if (run.status === "error") {
    return `<span class="status-badge status-error">✕ Error · ${escapeHtml(
      formatDuration(run.duration_ms)
    )}</span>`;
  }
  return `<span class="status-badge status-completed">✓ Done · ${escapeHtml(
    formatDuration(run.duration_ms)
  )}</span>`;
}

function getLiveActivitySummary(run) {
  const events = Array.isArray(run.events) ? run.events : [];
  if (events.length === 0) {
    return "Codex is starting or reasoning…";
  }
  const last = events[events.length - 1];
  if (last.kind === "command") {
    return `⌘ ${last.command || "Running command"}`;
  }
  if (last.kind === "reasoning") {
    return `💭 ${(last.text || "Reasoning…").replace(/\s+/g, " ").trim()}`;
  }
  if (last.kind === "file_change") {
    return `✎ ${last.summary || "Editing files"}`;
  }
  if (last.kind === "message") {
    return `💬 ${(last.text || "").replace(/\s+/g, " ").trim()}`;
  }
  return "Running…";
}

function renderTraceTab(run) {
  const events = Array.isArray(run.events) ? run.events : [];
  if (events.length === 0) {
    if (run.status === "running") {
      return `<div class="empty-state">Codex is starting or reasoning; trace updates automatically…</div>`;
    }
    return `<div class="empty-state">No intermediate commands or reasoning events recorded.</div>`;
  }

  return `<div class="trace-list">${events
    .map((ev, idx) => {
      const key = ev.id || `ev-${idx}`;
      const isOpen = state.expandedDetails.has(key);
      if (ev.kind === "reasoning") {
        return `<div class="trace-item">
          <div class="trace-item-head">
            <span class="trace-kind">💭 Reasoning</span>
            <span class="pill-muted">${escapeHtml(ev.ts || "")}</span>
          </div>
          <div class="trace-text">${escapeHtml(ev.text || "(thinking...)")}</div>
        </div>`;
      }
      if (ev.kind === "command") {
        const badge =
          ev.status === "in_progress"
            ? `<span class="status-badge status-running"><span class="dot-pulse"></span>running</span>`
            : ev.exit_code === 0
              ? `<span class="status-badge status-completed">exit 0</span>`
              : `<span class="status-badge status-error">exit ${escapeHtml(
                  ev.exit_code ?? "?"
                )}</span>`;
        const outputBlock =
          ev.output && ev.output.trim()
            ? `<details class="trace-output" data-detail-key="${escapeHtml(key)}"${
                isOpen ? " open" : ""
              }><summary>Command output (${ev.output.length} chars)</summary><pre>${escapeHtml(
                ev.output
              )}</pre></details>`
            : "";
        return `<div class="trace-item">
          <div class="trace-item-head">
            <span class="trace-kind">⌘ Shell Command</span>
            <span>${badge} <span class="pill-muted">${escapeHtml(
          ev.ts || ""
        )}</span></span>
          </div>
          <div class="trace-cmd">${escapeHtml(ev.command || "")}</div>
          ${outputBlock}
        </div>`;
      }
      if (ev.kind === "file_change") {
        return `<div class="trace-item">
          <div class="trace-item-head">
            <span class="trace-kind">✎ File Change</span>
            <span class="pill-muted">${escapeHtml(ev.ts || "")}</span>
          </div>
          <div class="trace-cmd">${escapeHtml(ev.summary || "")}</div>
        </div>`;
      }
      if (ev.kind === "mcp_tool") {
        return `<div class="trace-item">
          <div class="trace-item-head">
            <span class="trace-kind">🔌 MCP Tool</span>
            <span class="pill-muted">${escapeHtml(ev.ts || "")}</span>
          </div>
          <div class="trace-cmd">${escapeHtml(ev.summary || "")}</div>
        </div>`;
      }
      if (ev.kind === "error") {
        return `<div class="trace-item">
          <div class="trace-item-head">
            <span class="trace-kind">⚠ Error</span>
            <span class="status-badge status-error">${escapeHtml(ev.ts || "")}</span>
          </div>
          <div class="trace-text">${escapeHtml(ev.text || "")}</div>
        </div>`;
      }
      return `<div class="trace-item">
        <div class="trace-item-head">
          <span class="trace-kind">💬 Message</span>
          <span class="pill-muted">${escapeHtml(ev.ts || "")}</span>
        </div>
        <div class="trace-text">${escapeHtml(ev.text || "")}</div>
      </div>`;
    })
    .join("")}</div>`;
}

function renderOutputTab(run) {
  const blocks = [];
  if (Array.isArray(run.errors) && run.errors.length > 0) {
    blocks.push(
      `<div class="banner-err">${escapeHtml(run.errors.join("\n"))}</div>`
    );
  }
  if (Array.isArray(run.file_changes) && run.file_changes.length > 0) {
    blocks.push(
      `<div class="section-label"><span>Modified Files (${run.file_changes.length})</span></div>` +
        `<pre class="code-box">${escapeHtml(run.file_changes.join("\n"))}</pre>`
    );
  }
  if (run.output && run.output.trim()) {
    blocks.push(
      state.rawOutput
        ? `<pre class="code-box">${escapeHtml(run.output)}</pre>`
        : renderMarkdownSafe(run.output)
    );
  } else if (run.status === "running") {
    const lastMsg = [...(run.events || [])]
      .reverse()
      .find((e) => e.kind === "message" || e.kind === "reasoning");
    blocks.push(
      `<div class="banner-warn">Codex is running in the background. Output will appear automatically when finished — switch to Trace for live progress.</div>`
    );
    if (lastMsg?.text) {
      blocks.push(
        `<div class="section-label"><span>Latest Activity (${escapeHtml(
          lastMsg.ts || ""
        )})</span></div>` + renderMarkdownSafe(lastMsg.text)
      );
    }
  } else {
    blocks.push(`<div class="empty-state">No text output returned.</div>`);
  }
  return blocks.join("");
}

function renderInputTab(run) {
  const metaOpen = state.expandedDetails.has("__meta__");
  const rows = [
    ["Working Dir", run.cwd || "-"],
    ["Model", formatModelTag(run)],
    ["Sandbox", run.sandbox || "-"],
    ["Run ID", run.run_id || "-"],
    ["Log File", run.log_file || "-"],
  ];

  const sessionRow = run.session_id
    ? `<tr><th>Session ID</th><td><div class="meta-inline-row"><span>${escapeHtml(
        run.session_id
      )}</span><button class="btn" data-action="copy-session">Copy</button></div></td></tr>`
    : `<tr><th>Session ID</th><td>(pending)</td></tr>`;

  const metaTable = `
    <details class="meta-details" data-detail-key="__meta__"${metaOpen ? " open" : ""}>
      <summary>Invocation Details &amp; Paths</summary>
      <table class="meta-table">
        <tbody>
          ${rows
            .map(
              ([k, v]) =>
                `<tr><th>${escapeHtml(k)}</th><td>${escapeHtml(v)}</td></tr>`
            )
            .join("")}
          ${sessionRow}
        </tbody>
      </table>
    </details>
  `;

  return `
    <div class="section-label">
      <span>Input Prompt</span>
      <button class="btn" data-action="copy-prompt">Copy Prompt</button>
    </div>
    <pre class="prompt-box">${escapeHtml(run.prompt || "(no custom prompt)")}</pre>
    ${metaTable}
  `;
}

function renderSummaryBar(run, showExpandToggle) {
  const usage = formatUsageDisplay(run.usage);
  const folder = basenamePath(run.cwd);
  const modelLabel = formatModelTag(run);

  return `
    <div class="summary-bar">
      <div class="summary-left">
        ${renderStatusBadge(run)}
        <span class="summary-title mono">${escapeHtml(run.tool || "codex")}</span>
        <span class="summary-sub mono">${escapeHtml(modelLabel)}</span>
        ${
          folder
            ? `<span class="pill-muted mono" title="${escapeHtml(run.cwd || "")}">${escapeHtml(
                folder
              )}</span>`
            : ""
        }
      </div>
      <div class="summary-right">
        ${
          usage.short
            ? `<span class="summary-tokens" title="${escapeHtml(usage.full)}">${escapeHtml(
                usage.short
              )}</span>`
            : ""
        }
        <button class="btn btn-ghost" data-action="open-log"${
          run.log_file_uri || run.log_file ? "" : " disabled"
        }>Open Log</button>
        ${
          showExpandToggle
            ? `<button class="btn btn-primary-soft" data-action="toggle-expand">${
                state.inlineExpanded ? "Collapse ▴" : "Details ▾"
              }</button>`
            : `<button class="btn" data-action="copy-output"${
                run.output ? "" : " disabled"
              }>Copy Output</button>`
        }
      </div>
    </div>
  `;
}

function renderCompactPreview(run) {
  if (run.status === "running") {
    const stepCount = Array.isArray(run.events) ? run.events.length : 0;
    return `
      <div class="compact-preview" data-action="toggle-expand">
        <div class="compact-preview-live">
          <span class="compact-preview-ticker">${escapeHtml(
            getLiveActivitySummary(run)
          )}</span>
          <span class="pill-muted">${stepCount} steps</span>
        </div>
      </div>
    `;
  }
  const previewSource =
    (run.output && run.output.trim()) ||
    (Array.isArray(run.errors) && run.errors.join(" ")) ||
    run.prompt ||
    "(no output)";
  const cleanPreview = stripMarkdownForPreview(previewSource);
  return `
    <div class="compact-preview" data-action="toggle-expand" title="Click to expand output, trace, and input">
      <div class="compact-preview-text">${escapeHtml(cleanPreview)}</div>
    </div>
  `;
}

function renderDetailPane(run, isInlineMode) {
  if (!run) {
    return `<div class="detail-pane"><div class="empty-state">No Codex runs recorded yet. Invoke <code>codex_exec</code> or <code>codex_review</code> to get started.</div></div>`;
  }

  const headerHtml = renderSummaryBar(run, isInlineMode);

  if (isInlineMode && !state.inlineExpanded) {
    return `<div class="detail-pane">${headerHtml}${renderCompactPreview(run)}</div>`;
  }

  const traceCount = Array.isArray(run.events) ? run.events.length : 0;
  const tabBody =
    state.activeTab === "trace"
      ? renderTraceTab(run)
      : state.activeTab === "input"
        ? renderInputTab(run)
        : renderOutputTab(run);

  const tabActions =
    state.activeTab === "output"
      ? `<button class="btn btn-ghost" data-action="toggle-raw">${
          state.rawOutput ? "Formatted" : "Raw"
        }</button><button class="btn" data-action="copy-output"${
          run.output ? "" : " disabled"
        }>Copy Output</button>`
      : "";

  return `
    <div class="detail-pane">
      ${headerHtml}
      <div class="tabs-bar">
        <div class="tabs">
          <button class="tab-btn${
            state.activeTab === "output" ? " active" : ""
          }" data-tab="output">Output</button>
          <button class="tab-btn${
            state.activeTab === "trace" ? " active" : ""
          }" data-tab="trace">Trace <span class="tab-count">${traceCount}</span></button>
          <button class="tab-btn${
            state.activeTab === "input" ? " active" : ""
          }" data-tab="input">Input</button>
        </div>
        <div class="tab-actions">${tabActions}</div>
      </div>
      <div class="tab-content" id="tab-content">${tabBody}</div>
    </div>
  `;
}

function getFilteredRuns() {
  return state.runs.filter((r) => {
    if (state.filter === "running") return r.status === "running";
    if (state.filter === "exec")
      return r.tool === "codex_exec" || r.tool === "codex_resume";
    if (state.filter === "review") return r.tool === "codex_review";
    return true;
  });
}

function renderInspectorView() {
  const runningCount = state.runs.filter((r) => r.status === "running").length;
  const filtered = getFilteredRuns();
  const filters = [
    ["all", `All (${state.runs.length})`],
    ["running", `Running (${runningCount})`],
    ["exec", "Exec / Resume"],
    ["review", "Review"],
  ];

  const listHtml =
    filtered.length === 0
      ? `<div class="empty-state">No matching runs</div>`
      : filtered
          .map((r) => {
            const selected = r.run_id === state.selectedRunId;
            return `<button class="run-item${
              selected ? " selected" : ""
            }" data-run-id="${escapeHtml(r.run_id)}">
              <div class="run-item-top">
                <span class="run-item-tool"><span class="status-dot ${escapeHtml(
                  r.status
                )}"></span>${escapeHtml(r.tool)}</span>
                <span class="mono">${escapeHtml(formatClock(r.started_at))}</span>
              </div>
              <div class="run-item-meta">
                <span class="mono">${escapeHtml(basenamePath(r.cwd) || "-")}</span>
                <span>${escapeHtml(formatDuration(r.duration_ms))} · ${
              r.event_count || 0
            } steps</span>
              </div>
              <div class="run-item-preview">${escapeHtml(
                r.prompt_preview || "(no preview)"
              )}</div>
            </button>`;
          })
          .join("");

  return `
    <div class="toolbar">
      <div class="toolbar-left">
        <span class="title-text">Codex Inspector</span>
        ${
          runningCount > 0
            ? `<span class="status-badge status-running"><span class="dot-pulse"></span>${runningCount} running</span>`
            : `<span class="pill-muted">Idle</span>`
        }
      </div>
      <div class="toolbar-right">
        ${filters
          .map(
            ([id, label]) =>
              `<button class="btn-filter${
                state.filter === id ? " active" : ""
              }" data-filter="${id}">${escapeHtml(label)}</button>`
          )
          .join("")}
        <button class="btn" data-action="refresh">Refresh</button>
      </div>
    </div>
    <div class="inspector-body">
      <div class="run-list" id="run-list">${listHtml}</div>
      ${renderDetailPane(state.currentRun, false)}
    </div>
  `;
}

function render() {
  if (!rootEl) return;
  const prevScroll = document.getElementById("tab-content")?.scrollTop || 0;
  const prevListScroll = document.getElementById("run-list")?.scrollTop || 0;

  rootEl.innerHTML =
    state.mode === "inspector"
      ? renderInspectorView()
      : renderDetailPane(state.currentRun, true);

  const tabContent = document.getElementById("tab-content");
  if (tabContent) tabContent.scrollTop = prevScroll;
  const runList = document.getElementById("run-list");
  if (runList) runList.scrollTop = prevListScroll;
}

rootEl.addEventListener("click", async (event) => {
  const target = event.target.closest(
    "[data-action], [data-tab], [data-filter], [data-run-id]"
  );
  if (!target) return;

  const tab = target.dataset.tab;
  if (tab) {
    state.activeTab = tab;
    state.userPinnedTab = true;
    render();
    return;
  }

  const filter = target.dataset.filter;
  if (filter) {
    state.filter = filter;
    render();
    return;
  }

  const runId = target.dataset.runId;
  if (runId) {
    state.selectedRunId = runId;
    state.expandedDetails.clear();
    render();
    const full = await fetchRunDetail({ run_id: runId });
    if (full) {
      state.currentRun = full;
      render();
    }
    return;
  }

  const action = target.dataset.action;
  if (action === "toggle-expand") {
    state.inlineExpanded = !state.inlineExpanded;
    render();
  } else if (action === "toggle-raw") {
    state.rawOutput = !state.rawOutput;
    render();
  } else if (action === "refresh") {
    await refreshInspector(true);
    showToast("Refreshed");
  } else if (action === "open-log") {
    await openMarkdownLog(state.currentRun);
  } else if (action === "copy-output") {
    await copyText(state.currentRun?.output || "", "Copied output");
  } else if (action === "copy-prompt") {
    await copyText(state.currentRun?.prompt || "", "Copied prompt");
  } else if (action === "copy-session") {
    await copyText(state.currentRun?.session_id || "", "Copied session ID");
  }
});

rootEl.addEventListener(
  "toggle",
  (event) => {
    const details = event.target;
    if (details?.tagName === "DETAILS" && details.dataset.detailKey) {
      if (details.open) {
        state.expandedDetails.add(details.dataset.detailKey);
      } else {
        state.expandedDetails.delete(details.dataset.detailKey);
      }
    }
  },
  true
);

setMode("inline");
render();

async function boot() {
  try {
    await app.connect();
    state.connected = true;
    const ctx = app.getHostContext();
    applyHostTheme(ctx);
    if (ctx?.toolInfo?.tool?.name) {
      state.toolName = ctx.toolInfo.tool.name;
    }

    if (state.mode === "inspector" || state.toolName === "codex_inspector") {
      setMode("inspector");
      await refreshInspector(true);
      startInspectorPolling();
    } else if (state.currentRun?.status === "running") {
      startInlinePolling();
    } else {
      setTimeout(() => {
        if (!state.receivedHostEvent && state.mode !== "inspector") {
          setMode("inspector");
          refreshInspector(true);
          startInspectorPolling();
        }
      }, 600);
    }
  } catch (err) {
    if (rootEl) {
      rootEl.innerHTML = `<div class="banner-err">Failed to connect to MCP App Host: ${escapeHtml(
        err instanceof Error ? err.message : String(err)
      )}</div>`;
    }
  }
}

boot();
