import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, promises as fs, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(SCRIPT_DIR, "..");
const DEFAULT_DATA_DIR = join(
  homedir(),
  ".gemini",
  "antigravity",
  "plugin_data",
  "agy-codex-bridge"
);
const DEFAULT_UI_HTML = join(PLUGIN_ROOT, "ui", "inspector.html");

const UI_RESOURCE_URI = "ui://agy-codex-bridge/inspector.html";
const UI_MIME_TYPE = "text/html;profile=mcp-app";

const VALID_REASONING_EFFORTS = [
  "low",
  "medium",
  "high",
  "xhigh",
  "ultra",
  "max",
];
const DEFAULT_MODEL = (process.env.CODEX_DEFAULT_MODEL || "").trim();
const rawDefaultEffort = (
  process.env.CODEX_DEFAULT_REASONING_EFFORT || ""
).trim();
const DEFAULT_REASONING_EFFORT = VALID_REASONING_EFFORTS.includes(
  rawDefaultEffort
)
  ? rawDefaultEffort
  : "";

function resolveEnvPath(envVarName, fallback) {
  const val = (process.env[envVarName] || "").trim();
  if (!val || val.includes("${")) {
    return fallback;
  }
  return resolve(val);
}

const DATA_DIR = resolveEnvPath("CODEX_BRIDGE_DATA_DIR", DEFAULT_DATA_DIR);
const RUNS_DIR = join(DATA_DIR, "runs");
const LOGS_DIR = join(DATA_DIR, "logs");
const UI_HTML_PATH = resolveEnvPath("CODEX_BRIDGE_UI_HTML", DEFAULT_UI_HTML);

const SERVER_INFO = { name: "agy-codex-bridge", version: "1.2.0" };
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const DEFAULT_TIMEOUT_SEC = 1200;
const MIN_TIMEOUT_SEC = 30;
const MAX_TIMEOUT_SEC = 3600;
const DEFAULT_WAIT_SEC = 120;
const MIN_WAIT_SEC = 5;
const MAX_WAIT_SEC = 140;
const MAX_STDERR_BYTES = 16 * 1024;
const MAX_FALLBACK_STDOUT_BYTES = 32 * 1024;
const MAX_EVENT_OUTPUT_CHARS = 4000;
const MAX_PERSISTED_RUN_JSON = 100;
const MAX_TRAJECTORY_TEXT_CHARS = 60000;
const MAX_TRAJECTORY_EVENTS = 80;
const MAX_RECENT_COMPLETED_CACHE = 40;

const activeChildren = new Set();
const activeRuns = new Map();
const bgJobs = new Map();
const recentCompleted = new Map();
let shuttingDown = false;

const INLINE_TOOL_META = {
  ui: {
    resourceUri: UI_RESOURCE_URI,
    visibility: ["model", "app"],
  },
};

const INSPECTOR_TOOL_META = {
  ui: {
    resourceUri: UI_RESOURCE_URI,
    visibility: ["model", "app"],
  },
  "com.google.antigravity/ui": {
    entrypoints: [
      { type: "aux_pane", title: "Codex Inspector" },
      { type: "global", title: "Codex Inspector" },
    ],
  },
};

const APP_ONLY_TOOL_META = {
  ui: {
    visibility: ["app"],
  },
};

const TOOLS = [
  {
    name: "codex_exec",
    title: "Codex Exec",
    description:
      "Run a new non-interactive OpenAI Codex CLI task in a target directory. If still running after wait_sec (default 120s), returns status='running' with run_id without killing Codex — call codex_wait(run_id) to finish waiting.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "Self-contained task instructions for Codex.",
        },
        cwd: {
          type: "string",
          description: "Absolute path to the project/working directory.",
        },
        sandbox: {
          type: "string",
          enum: ["workspace-write", "read-only", "danger-full-access"],
          default: "workspace-write",
          description: "Sandbox permission policy.",
        },
        model: {
          type: "string",
          description:
            "Optional model override (defaults to ~/.codex/config.toml or CODEX_DEFAULT_MODEL).",
        },
        reasoning_effort: {
          type: "string",
          enum: VALID_REASONING_EFFORTS,
          description:
            "Optional reasoning effort override (defaults to ~/.codex/config.toml or CODEX_DEFAULT_REASONING_EFFORT).",
        },
        add_dirs: {
          type: "array",
          items: { type: "string" },
          description: "Additional writable directories (--add-dir).",
        },
        images: {
          type: "array",
          items: { type: "string" },
          description: "Optional image file paths (-i).",
        },
        ephemeral: {
          type: "boolean",
          default: false,
          description: "If true, do not persist session files to disk.",
        },
        wait_sec: {
          type: "number",
          default: 120,
          description:
            "Max seconds to wait in this single MCP call before returning status='running' with run_id for codex_wait (5-140, default 120). Does NOT kill Codex.",
        },
        timeout_sec: {
          type: "number",
          default: 1200,
          description:
            "Hard execution timeout in seconds before killing Codex (30-3600, default 1200).",
        },
      },
      required: ["prompt", "cwd"],
      additionalProperties: false,
    },
    _meta: INLINE_TOOL_META,
  },
  {
    name: "codex_resume",
    title: "Codex Resume",
    description:
      "Continue a previous Codex session by session_id (returned by codex_exec), or 'last' for the most recent session. If still running after wait_sec (default 120s), returns status='running' with run_id for codex_wait.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description: "UUID/thread ID from codex_exec, or 'last'.",
        },
        prompt: {
          type: "string",
          description: "Follow-up instructions or fixes.",
        },
        cwd: {
          type: "string",
          description:
            "Optional working directory (if omitted, searches across directories with --all).",
        },
        model: {
          type: "string",
          description:
            "Optional model override (defaults to ~/.codex/config.toml or CODEX_DEFAULT_MODEL).",
        },
        reasoning_effort: {
          type: "string",
          enum: VALID_REASONING_EFFORTS,
          description:
            "Optional reasoning effort override (defaults to ~/.codex/config.toml or CODEX_DEFAULT_REASONING_EFFORT).",
        },
        wait_sec: {
          type: "number",
          default: 120,
          description:
            "Max seconds to wait in this single MCP call before returning status='running' with run_id for codex_wait (5-140, default 120). Does NOT kill Codex.",
        },
        timeout_sec: {
          type: "number",
          default: 1200,
          description:
            "Hard execution timeout in seconds before killing Codex (30-3600, default 1200).",
        },
      },
      required: ["session_id", "prompt"],
      additionalProperties: false,
    },
    _meta: INLINE_TOOL_META,
  },
  {
    name: "codex_review",
    title: "Codex Review",
    description:
      "Run a strictly read-only Codex code review on a Git repository. If still running after wait_sec (default 120s), returns status='running' with run_id without killing Codex — call codex_wait(run_id) to finish waiting.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Absolute path to the Git repository.",
        },
        scope: {
          type: "string",
          enum: ["uncommitted", "base", "commit", "custom"],
          default: "uncommitted",
          description: "What changes to review.",
        },
        base: {
          type: "string",
          description: "Base branch name when scope is 'base'.",
        },
        commit: {
          type: "string",
          description: "Commit SHA when scope is 'commit'.",
        },
        prompt: {
          type: "string",
          description:
            "Custom review focus/instructions (required when scope is 'custom').",
        },
        model: {
          type: "string",
          description:
            "Optional model override (defaults to ~/.codex/config.toml or CODEX_DEFAULT_MODEL).",
        },
        reasoning_effort: {
          type: "string",
          enum: VALID_REASONING_EFFORTS,
          description:
            "Optional reasoning effort override (defaults to ~/.codex/config.toml or CODEX_DEFAULT_REASONING_EFFORT).",
        },
        ephemeral: {
          type: "boolean",
          default: false,
          description:
            "If true, do not persist Codex session files on disk (defaults to false so sessions are retained).",
        },
        wait_sec: {
          type: "number",
          default: 120,
          description:
            "Max seconds to wait in this single MCP call before returning status='running' with run_id for codex_wait (5-140, default 120). Does NOT kill Codex.",
        },
        timeout_sec: {
          type: "number",
          default: 1200,
          description:
            "Hard execution timeout in seconds before killing Codex (30-3600, default 1200).",
        },
      },
      required: ["cwd"],
      additionalProperties: false,
    },
    _meta: INLINE_TOOL_META,
  },
  {
    name: "codex_wait",
    title: "Codex Wait",
    description:
      "Wait up to wait_sec (default 120s) for an in-progress Codex run_id to finish. Call repeatedly while status is 'running'. Never kills Codex.",
    inputSchema: {
      type: "object",
      properties: {
        run_id: {
          type: "string",
          description:
            "The run_id returned by codex_exec, codex_resume, or codex_review.",
        },
        wait_sec: {
          type: "number",
          default: 120,
          description: "Max seconds to wait in this call (5-140, default 120).",
        },
      },
      required: ["run_id"],
      additionalProperties: false,
    },
  },
  {
    name: "codex_inspector",
    title: "Codex Inspector",
    description:
      "Open the Codex Inspector UI to browse active and historical Codex runs, input prompts, live execution traces, and outputs.",
    inputSchema: {
      type: "object",
      properties: {
        run_id: {
          type: "string",
          description: "Optional specific run_id to focus.",
        },
      },
      additionalProperties: false,
    },
    _meta: INSPECTOR_TOOL_META,
  },
  {
    name: "codex_app_list_runs",
    title: "List Codex Runs (App)",
    description: "App-only tool: list active and recent persisted Codex runs.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "number",
          default: 50,
          description: "Maximum number of runs to return (1-100).",
        },
      },
      additionalProperties: false,
    },
    _meta: APP_ONLY_TOOL_META,
  },
  {
    name: "codex_app_get_run",
    title: "Get Codex Run Detail (App)",
    description:
      "App-only tool: get full details of a Codex run by run_id or match an active run.",
    inputSchema: {
      type: "object",
      properties: {
        run_id: {
          type: "string",
          description: "Optional specific run_id to fetch.",
        },
        match_cwd: {
          type: "string",
          description: "Optional cwd hint to match an active or recent run.",
        },
        match_prompt_prefix: {
          type: "string",
          description:
            "Optional prompt prefix hint to match an active or recent run.",
        },
      },
      additionalProperties: false,
    },
    _meta: APP_ONLY_TOOL_META,
  },
];

function logError(message) {
  process.stderr.write(`[agy-codex-bridge] ${message}\n`);
}

function sendJsonRpc(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function sendResult(id, result) {
  sendJsonRpc({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const error =
    data === undefined ? { code, message } : { code, message, data };
  sendJsonRpc({ jsonrpc: "2.0", id, error });
}

function toFileUri(filePath) {
  return pathToFileURL(resolve(filePath)).href;
}

function isFile(filePath) {
  try {
    return Boolean(filePath) && existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function resolveCodexBin() {
  const explicit = (process.env.CODEX_BIN || "").trim();
  if (explicit && !explicit.includes("${")) {
    const resolved = resolve(explicit);
    if (isFile(resolved)) {
      return resolved;
    }
    throw new Error(`Configured CODEX_BIN not found: ${resolved}`);
  }

  const isWin = process.platform === "win32";
  const pathDirs = (process.env.PATH || "")
    .split(delimiter)
    .map((d) => d.trim().replace(/^"|"$/g, ""))
    .filter(Boolean);
  const binNames = isWin ? ["codex.exe", "codex.cmd", "codex"] : ["codex"];

  for (const dir of pathDirs) {
    for (const name of binNames) {
      const candidate = join(dir, name);
      if (isFile(candidate)) {
        return candidate;
      }
    }
  }

  const fallbacks = isWin
    ? [
        process.env.LOCALAPPDATA
          ? join(
              process.env.LOCALAPPDATA,
              "Programs",
              "OpenAI",
              "Codex",
              "bin",
              "codex.exe"
            )
          : "",
        process.env.APPDATA ? join(process.env.APPDATA, "npm", "codex.cmd") : "",
        join(homedir(), ".local", "bin", "codex.exe"),
      ]
    : [
        "/opt/homebrew/bin/codex",
        "/usr/local/bin/codex",
        join(homedir(), ".local", "bin", "codex"),
        join(homedir(), ".npm-global", "bin", "codex"),
      ];

  for (const candidate of fallbacks) {
    if (isFile(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    "Codex CLI binary not found on PATH or standard install directories. Install OpenAI Codex CLI or set CODEX_BIN in mcp_config.json."
  );
}

function spawnCodexProcess(codexBin, args, cwd) {
  const isWinCmd =
    process.platform === "win32" && /\.(cmd|bat)$/i.test(codexBin);
  if (isWinCmd) {
    const comSpec = process.env.ComSpec || "cmd.exe";
    return spawn(comSpec, ["/d", "/c", codexBin, ...args], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
  }
  return spawn(codexBin, args, {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatLocalDateParts(date) {
  const yyyy = date.getFullYear();
  const mm = pad2(date.getMonth() + 1);
  const dd = pad2(date.getDate());
  const hh = pad2(date.getHours());
  const mi = pad2(date.getMinutes());
  const ss = pad2(date.getSeconds());
  return {
    dateFolder: `${yyyy}-${mm}-${dd}`,
    dateCompact: `${yyyy}${mm}${dd}`,
    timeCompact: `${hh}${mi}${ss}`,
    timeClock: `${hh}:${mi}:${ss}`,
  };
}

function truncateText(text, maxChars) {
  if (typeof text !== "string") {
    return "";
  }
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`;
}

function markdownFence(content, lang = "text") {
  const str = String(content ?? "");
  const matches = str.match(/`+/g);
  const maxRun = matches ? Math.max(...matches.map((m) => m.length)) : 0;
  const fence = "`".repeat(Math.max(3, maxRun + 1));
  return `${fence}${lang}\n${str}\n${fence}`;
}

function hasGitDir(dir) {
  let current = resolve(dir);
  while (true) {
    if (existsSync(join(current, ".git"))) {
      return true;
    }
    const parent = dirname(current);
    if (parent === current) {
      return false;
    }
    current = parent;
  }
}

function validateDir(dir, label = "cwd") {
  if (typeof dir !== "string" || dir.trim().length === 0) {
    throw new Error(`${label} must be a non-empty directory path.`);
  }
  const resolved = resolve(dir.trim());
  if (!existsSync(resolved)) {
    throw new Error(`${label} does not exist: ${resolved}`);
  }
  if (!statSync(resolved).isDirectory()) {
    throw new Error(`${label} is not a directory: ${resolved}`);
  }
  return resolved;
}

function validateNonEmptyString(value, fieldName) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${fieldName} must be a non-empty string.`);
  }
  return value;
}

function validateStringArray(value, fieldName) {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error(`${fieldName} must be an array of strings.`);
  }
  return value.map((item, idx) => {
    if (typeof item !== "string" || item.trim().length === 0) {
      throw new Error(`${fieldName}[${idx}] must be a non-empty string.`);
    }
    return item.trim();
  });
}

function clampTimeout(timeoutSec) {
  if (timeoutSec === undefined || timeoutSec === null) {
    return DEFAULT_TIMEOUT_SEC;
  }
  const parsed = Number(timeoutSec);
  if (!Number.isFinite(parsed)) {
    throw new Error("timeout_sec must be a finite number.");
  }
  return Math.min(
    MAX_TIMEOUT_SEC,
    Math.max(MIN_TIMEOUT_SEC, Math.floor(parsed))
  );
}

function clampWaitSec(waitSec) {
  if (waitSec === undefined || waitSec === null) {
    return DEFAULT_WAIT_SEC;
  }
  const parsed = Number(waitSec);
  if (!Number.isFinite(parsed)) {
    throw new Error("wait_sec must be a finite number.");
  }
  return Math.min(MAX_WAIT_SEC, Math.max(MIN_WAIT_SEC, Math.floor(parsed)));
}

function resolveModel(rawModel) {
  if (rawModel === undefined || rawModel === null) {
    return DEFAULT_MODEL;
  }
  if (typeof rawModel !== "string") {
    throw new Error("model must be a string.");
  }
  const trimmed = rawModel.trim();
  return trimmed || DEFAULT_MODEL;
}

function resolveReasoningEffort(rawEffort) {
  if (rawEffort === undefined || rawEffort === null || rawEffort === "") {
    return DEFAULT_REASONING_EFFORT;
  }
  if (typeof rawEffort !== "string") {
    throw new Error("reasoning_effort must be a string.");
  }
  const trimmed = rawEffort.trim();
  if (!trimmed) {
    return DEFAULT_REASONING_EFFORT;
  }
  if (!VALID_REASONING_EFFORTS.includes(trimmed)) {
    throw new Error(
      `Invalid reasoning_effort: ${trimmed}. Must be one of: ${VALID_REASONING_EFFORTS.join(", ")}.`
    );
  }
  return trimmed;
}

function appendCappedTail(existing, chunk, maxBytes) {
  const combined = existing + chunk;
  if (Buffer.byteLength(combined, "utf8") <= maxBytes) {
    return combined;
  }
  return combined.slice(-maxBytes);
}

function formatFileChange(item) {
  if (Array.isArray(item.changes) && item.changes.length > 0) {
    return item.changes
      .map((change) => {
        const kind = change.kind || change.type || "changed";
        const filePath = change.path || change.file || "";
        return filePath ? `${kind}: ${filePath}` : JSON.stringify(change);
      })
      .join(", ");
  }
  if (typeof item.path === "string" && item.path.length > 0) {
    return `${item.kind || "changed"}: ${item.path}`;
  }
  return "";
}

function extractCommandString(item) {
  if (typeof item.command === "string") {
    return item.command;
  }
  if (Array.isArray(item.command)) {
    return item.command.join(" ");
  }
  if (typeof item.cmd === "string") {
    return item.cmd;
  }
  return "";
}

function upsertRunEvent(runRecord, entry) {
  if (entry.id) {
    const idx = runRecord.events.findIndex((e) => e.id === entry.id);
    if (idx !== -1) {
      runRecord.events[idx] = { ...runRecord.events[idx], ...entry };
      return;
    }
  }
  runRecord.events.push(entry);
}

function formatTraceEntryMarkdown(entry) {
  const ts = entry.ts || "";
  if (entry.kind === "reasoning") {
    return `### Reasoning (${ts})\n\n${entry.text || ""}\n\n`;
  }
  if (entry.kind === "command") {
    const exitPart =
      entry.exit_code !== undefined && entry.exit_code !== null
        ? `, exit=${entry.exit_code}`
        : "";
    const sections = [
      `### Command (${ts}${exitPart})`,
      "",
      markdownFence(entry.command || "", "bash"),
    ];
    if (entry.output && entry.output.trim()) {
      sections.push("", markdownFence(entry.output.trim(), "text"));
    }
    sections.push("", "");
    return sections.join("\n");
  }
  if (entry.kind === "file_change") {
    return `### File Change (${ts})\n\n- ${entry.summary || ""}\n\n`;
  }
  if (entry.kind === "mcp_tool") {
    return `### MCP Tool (${ts})\n\n- ${entry.summary || ""} (${entry.status || "completed"})\n\n`;
  }
  if (entry.kind === "error") {
    return `### Error (${ts})\n\n${entry.text || ""}\n\n`;
  }
  return "";
}

function parseJsonlLine(line, state, runRecord, enqueueMdAppend) {
  const trimmed = line.trim();
  if (!trimmed) {
    return;
  }
  if (trimmed.startsWith("{")) {
    try {
      const evt = JSON.parse(trimmed);
      const foundThreadId =
        evt.thread_id || evt.session_id || evt.thread?.id || undefined;
      if (typeof foundThreadId === "string" && foundThreadId.length > 0) {
        state.threadId = foundThreadId;
        if (runRecord) {
          runRecord.session_id = foundThreadId;
        }
      }

      const ts = formatLocalDateParts(new Date()).timeClock;

      if (
        (evt.type === "item.started" ||
          evt.type === "item.updated" ||
          evt.type === "item.completed") &&
        evt.item
      ) {
        const item = evt.item;
        const isCompleted = evt.type === "item.completed";
        const status =
          item.status || (isCompleted ? "completed" : "in_progress");

        if (item.type === "reasoning") {
          const text =
            typeof item.text === "string"
              ? item.text
              : typeof item.summary === "string"
                ? item.summary
                : "";
          if (runRecord && (text || !isCompleted)) {
            const entry = {
              id: item.id || `reasoning-${runRecord.events.length}`,
              kind: "reasoning",
              status,
              ts,
              text: truncateText(text, MAX_EVENT_OUTPUT_CHARS),
            };
            upsertRunEvent(runRecord, entry);
            if (isCompleted && text.trim()) {
              enqueueMdAppend(formatTraceEntryMarkdown(entry));
            }
          }
        } else if (item.type === "command_execution") {
          const command = extractCommandString(item);
          const output =
            typeof item.aggregated_output === "string"
              ? item.aggregated_output
              : typeof item.output === "string"
                ? item.output
                : "";
          const exitCode =
            item.exit_code !== undefined ? item.exit_code : null;
          if (runRecord) {
            const entry = {
              id: item.id || `cmd-${runRecord.events.length}`,
              kind: "command",
              status,
              ts,
              command,
              exit_code: exitCode,
              output: truncateText(output, MAX_EVENT_OUTPUT_CHARS),
            };
            upsertRunEvent(runRecord, entry);
            if (isCompleted) {
              enqueueMdAppend(
                formatTraceEntryMarkdown({
                  ...entry,
                  output: truncateText(output, 12000),
                })
              );
            }
          }
        } else if (item.type === "file_change") {
          const summary = formatFileChange(item);
          if (summary && isCompleted) {
            state.fileChanges.push(summary);
          }
          if (runRecord && summary) {
            if (isCompleted) {
              runRecord.file_changes.push(summary);
            }
            const entry = {
              id: item.id || `file-${runRecord.events.length}`,
              kind: "file_change",
              status,
              ts,
              summary,
            };
            upsertRunEvent(runRecord, entry);
            if (isCompleted) {
              enqueueMdAppend(formatTraceEntryMarkdown(entry));
            }
          }
        } else if (item.type === "mcp_tool_call") {
          const summary =
            [item.server, item.tool].filter(Boolean).join(".") ||
            item.name ||
            "mcp_tool";
          if (runRecord) {
            const entry = {
              id: item.id || `mcp-${runRecord.events.length}`,
              kind: "mcp_tool",
              status,
              ts,
              summary,
            };
            upsertRunEvent(runRecord, entry);
            if (isCompleted) {
              enqueueMdAppend(formatTraceEntryMarkdown(entry));
            }
          }
        } else if (
          item.type === "agent_message" &&
          typeof item.text === "string"
        ) {
          if (isCompleted) {
            state.agentMessages.push(item.text);
          }
          if (runRecord && item.text.trim()) {
            const entry = {
              id: item.id || `msg-${runRecord.events.length}`,
              kind: "message",
              status,
              ts,
              text: truncateText(item.text, MAX_EVENT_OUTPUT_CHARS),
            };
            upsertRunEvent(runRecord, entry);
          }
        }
      } else if (evt.type === "turn.completed" && evt.usage) {
        state.usage = evt.usage;
        if (runRecord) {
          runRecord.usage = evt.usage;
        }
      } else if (evt.type === "error" || evt.type === "turn.failed") {
        const errMsg =
          evt.message || evt.error?.message || JSON.stringify(evt);
        state.errors.push(errMsg);
        if (runRecord) {
          runRecord.errors.push(errMsg);
          const entry = {
            id: `err-${runRecord.events.length}`,
            kind: "error",
            status: "failed",
            ts,
            text: truncateText(errMsg, MAX_EVENT_OUTPUT_CHARS),
          };
          upsertRunEvent(runRecord, entry);
          enqueueMdAppend(formatTraceEntryMarkdown(entry));
        }
      }
      return;
    } catch {
      // Fall through to raw stdout capture if not valid JSON.
    }
  }
  state.fallbackStdout = appendCappedTail(
    state.fallbackStdout,
    `${line}\n`,
    MAX_FALLBACK_STDOUT_BYTES
  );
}

function formatUsageString(usage) {
  if (!usage || typeof usage !== "object") {
    return "";
  }
  const tokens = [];
  if (usage.input_tokens !== undefined) {
    tokens.push(`in=${usage.input_tokens}`);
  }
  if (usage.cached_input_tokens !== undefined) {
    tokens.push(`cached=${usage.cached_input_tokens}`);
  }
  if (usage.output_tokens !== undefined) {
    tokens.push(`out=${usage.output_tokens}`);
  }
  return tokens.join(", ");
}

function formatModelLabel(model, reasoningEffort) {
  const m = model || "default";
  return reasoningEffort ? `${m} (effort=${reasoningEffort})` : m;
}

function formatCodexResponse({
  runId,
  logFile,
  threadId,
  model,
  reasoningEffort,
  body,
  fileChanges,
  usage,
  errors,
  stderrText,
  exitCode,
  timedOut,
  timeoutSec,
  spawnError,
}) {
  const parts = [];
  if (threadId) {
    parts.push(`session_id: ${threadId}`);
  }

  const trimmedBody = (body || "").trim();
  if (trimmedBody) {
    parts.push(trimmedBody);
  } else if (errors.length > 0) {
    parts.push(errors.join("\n"));
  } else if (spawnError) {
    parts.push(`Failed to start Codex CLI: ${spawnError}`);
  } else {
    parts.push("(Codex returned no message output.)");
  }

  const meta = [];
  if (runId) {
    meta.push(`run_id: ${runId}`);
  }
  if (logFile) {
    meta.push(`log_file: ${logFile}`);
  }
  meta.push(`model: ${formatModelLabel(model, reasoningEffort)}`);
  if (fileChanges.length > 0) {
    meta.push(`files_changed: ${fileChanges.join("; ")}`);
  }
  const usageStr = formatUsageString(usage);
  if (usageStr) {
    meta.push(`usage: ${usageStr}`);
  }
  if (timedOut) {
    meta.push(`error: Timed out after ${timeoutSec}s`);
  }
  if (exitCode !== 0 && exitCode !== null) {
    meta.push(`exit_code: ${exitCode}`);
  }
  if (
    (timedOut || exitCode !== 0 || spawnError) &&
    errors.length > 0 &&
    trimmedBody
  ) {
    meta.push(`events_errors: ${errors.join(" | ")}`);
  }
  const trimmedStderr = (stderrText || "").trim();
  if ((timedOut || exitCode !== 0 || spawnError) && trimmedStderr) {
    const excerpt =
      trimmedStderr.length > 1500
        ? `...${trimmedStderr.slice(-1500)}`
        : trimmedStderr;
    meta.push(`stderr: ${excerpt}`);
  }

  if (meta.length > 0) {
    parts.push(`---\n${meta.join("\n")}`);
  }

  return parts.join("\n\n");
}

function summarizeRun(run) {
  const startedMs = Date.parse(run.started_at || "");
  const durationMs =
    run.status === "running" && Number.isFinite(startedMs)
      ? Math.max(0, Date.now() - startedMs)
      : run.duration_ms || 0;
  return {
    run_id: run.run_id,
    tool: run.tool,
    status: run.status,
    started_at: run.started_at,
    finished_at: run.finished_at || null,
    duration_ms: durationMs,
    cwd: run.cwd || "",
    model: run.model || "",
    reasoning_effort: run.reasoning_effort || "",
    sandbox: run.sandbox || "",
    session_id: run.session_id || "",
    prompt_preview: String(run.prompt || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 140),
    log_file: run.log_file || "",
    log_file_uri: run.log_file_uri || "",
    event_count: Array.isArray(run.events) ? run.events.length : 0,
  };
}

function cloneWithLiveDuration(run) {
  if (!run) {
    return null;
  }
  const startedMs = Date.parse(run.started_at || "");
  const durationMs =
    run.status === "running" && Number.isFinite(startedMs)
      ? Math.max(0, Date.now() - startedMs)
      : run.duration_ms || 0;
  return { ...run, duration_ms: durationMs };
}

function compactRunForTrajectory(run) {
  let truncated = false;
  let prompt = String(run.prompt || "");
  if (prompt.length > MAX_TRAJECTORY_TEXT_CHARS) {
    prompt = truncateText(prompt, MAX_TRAJECTORY_TEXT_CHARS);
    truncated = true;
  }
  let output = String(run.output || "");
  if (output.length > MAX_TRAJECTORY_TEXT_CHARS) {
    output = truncateText(output, MAX_TRAJECTORY_TEXT_CHARS);
    truncated = true;
  }
  const allEvents = Array.isArray(run.events) ? run.events : [];
  let events = allEvents;
  if (allEvents.length > MAX_TRAJECTORY_EVENTS) {
    events = allEvents.slice(-MAX_TRAJECTORY_EVENTS);
    truncated = true;
  }
  events = events.map((ev) => {
    const copy = { ...ev };
    if (typeof copy.output === "string" && copy.output.length > 2000) {
      copy.output = truncateText(copy.output, 2000);
      truncated = true;
    }
    if (typeof copy.text === "string" && copy.text.length > 2000) {
      copy.text = truncateText(copy.text, 2000);
      truncated = true;
    }
    return copy;
  });

  return {
    ...cloneWithLiveDuration(run),
    prompt,
    output,
    events,
    truncated,
  };
}

function isSafeRunId(runId) {
  return (
    typeof runId === "string" &&
    /^[A-Za-z0-9._-]+$/.test(runId) &&
    !runId.includes("..")
  );
}

async function readRunFile(runId) {
  if (!isSafeRunId(runId)) {
    return null;
  }
  const filePath = join(RUNS_DIR, `${runId}.json`);
  if (!existsSync(filePath)) {
    return null;
  }
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function pruneOldRunJsonFiles() {
  try {
    if (!existsSync(RUNS_DIR)) {
      return;
    }
    const entries = await fs.readdir(RUNS_DIR);
    const jsonFiles = entries.filter((f) => f.endsWith(".json")).sort();
    if (jsonFiles.length <= MAX_PERSISTED_RUN_JSON) {
      return;
    }
    const toRemove = jsonFiles.slice(
      0,
      jsonFiles.length - MAX_PERSISTED_RUN_JSON
    );
    await Promise.all(
      toRemove.map((file) => fs.unlink(join(RUNS_DIR, file)).catch(() => {}))
    );
  } catch {
    // Best-effort pruning only.
  }
}

function cacheCompletedJob(runId, entry) {
  recentCompleted.set(runId, { ...entry, cachedAt: Date.now() });
  if (recentCompleted.size > MAX_RECENT_COMPLETED_CACHE) {
    const oldestKey = recentCompleted.keys().next().value;
    if (oldestKey) {
      recentCompleted.delete(oldestKey);
    }
  }
}

async function listAllRuns(limit = 50) {
  const safeLimit = Math.min(100, Math.max(1, Math.floor(Number(limit) || 50)));
  const combined = new Map();

  for (const [id, run] of activeRuns.entries()) {
    combined.set(id, summarizeRun(run));
  }

  try {
    if (existsSync(RUNS_DIR)) {
      const entries = (await fs.readdir(RUNS_DIR))
        .filter((f) => f.endsWith(".json"))
        .sort()
        .reverse();
      for (const file of entries) {
        if (combined.size >= safeLimit + activeRuns.size) {
          break;
        }
        const runId = file.slice(0, -5);
        if (combined.has(runId)) {
          continue;
        }
        const parsed = await readRunFile(runId);
        if (parsed && parsed.run_id) {
          combined.set(parsed.run_id, summarizeRun(parsed));
        }
      }
    }
  } catch (err) {
    logError(`Failed to list runs: ${err.message}`);
  }

  return Array.from(combined.values())
    .sort((a, b) =>
      String(b.started_at || "").localeCompare(String(a.started_at || ""))
    )
    .slice(0, safeLimit);
}

function normalizePathForCompare(p) {
  const normalized = String(p || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function matchesHints(run, matchCwd, matchPromptPrefix) {
  const cwdHint = normalizePathForCompare(matchCwd);
  const promptHint = String(matchPromptPrefix || "").trim();
  if (cwdHint) {
    const runCwd = normalizePathForCompare(run.cwd);
    if (runCwd !== cwdHint) {
      return false;
    }
  }
  if (promptHint) {
    const runPrompt = String(run.prompt || "");
    if (!runPrompt.startsWith(promptHint) && !runPrompt.includes(promptHint)) {
      return false;
    }
  }
  return Boolean(cwdHint || promptHint);
}

async function getRunByIdOrMatch({ run_id, match_cwd, match_prompt_prefix }) {
  if (typeof run_id === "string" && run_id.trim()) {
    const id = run_id.trim();
    if (activeRuns.has(id)) {
      return cloneWithLiveDuration(activeRuns.get(id));
    }
    const cached = recentCompleted.get(id);
    if (cached?.runRecord) {
      return cloneWithLiveDuration(cached.runRecord);
    }
    return readRunFile(id);
  }

  const activeList = Array.from(activeRuns.values()).sort((a, b) =>
    String(b.started_at || "").localeCompare(String(a.started_at || ""))
  );

  if (activeList.length > 0) {
    const matchedActive = activeList.find((r) =>
      matchesHints(r, match_cwd, match_prompt_prefix)
    );
    if (matchedActive) {
      return cloneWithLiveDuration(matchedActive);
    }
    return cloneWithLiveDuration(activeList[0]);
  }

  if (existsSync(RUNS_DIR)) {
    const files = (await fs.readdir(RUNS_DIR))
      .filter((f) => f.endsWith(".json"))
      .sort()
      .reverse()
      .slice(0, 15);
    const loaded = [];
    for (const file of files) {
      const rec = await readRunFile(file.slice(0, -5));
      if (rec) {
        loaded.push(rec);
      }
    }
    if (match_cwd || match_prompt_prefix) {
      const matched = loaded.find((r) =>
        matchesHints(r, match_cwd, match_prompt_prefix)
      );
      if (matched) {
        return matched;
      }
    }
    if (loaded.length > 0) {
      return loaded[0];
    }
  }

  return null;
}

async function startCodexJob({
  toolName,
  args,
  cwd,
  sandbox,
  stdinText,
  displayPrompt,
  inputArgs,
  timeoutSec,
  lastMessageFile,
  model,
  reasoningEffort,
}) {
  const codexBin = resolveCodexBin();

  const startedDate = new Date();
  const startedMs = startedDate.getTime();
  const { dateFolder, dateCompact, timeCompact } =
    formatLocalDateParts(startedDate);
  const shortId = randomUUID().slice(0, 8);
  const toolShort = toolName.replace(/^codex_/, "");
  const runId = `${dateCompact}-${timeCompact}-${toolShort}-${shortId}`;

  const logDayDir = join(LOGS_DIR, dateFolder);
  const mdPath = join(logDayDir, `${timeCompact}-${toolShort}-${shortId}.md`);
  const jsonPath = join(RUNS_DIR, `${runId}.json`);

  await Promise.all([
    fs.mkdir(logDayDir, { recursive: true }),
    fs.mkdir(RUNS_DIR, { recursive: true }),
  ]);

  const promptText =
    typeof displayPrompt === "string" ? displayPrompt : stdinText || "";

  const runRecord = {
    run_id: runId,
    tool: toolName,
    status: "running",
    started_at: startedDate.toISOString(),
    finished_at: null,
    duration_ms: 0,
    cwd,
    sandbox: sandbox || "",
    model,
    reasoning_effort: reasoningEffort,
    session_id: "",
    input_args: inputArgs || {},
    prompt: promptText,
    events: [],
    file_changes: [],
    output: "",
    usage: null,
    exit_code: null,
    errors: [],
    log_file: mdPath,
    log_file_uri: toFileUri(mdPath),
  };

  activeRuns.set(runId, runRecord);

  const initialMarkdown = [
    `# Codex Run: \`${toolName}\``,
    "",
    "| Field | Value |",
    "| :--- | :--- |",
    `| run_id | \`${runId}\` |`,
    `| started_at | \`${runRecord.started_at}\` |`,
    `| cwd | \`${cwd}\` |`,
    `| model | \`${formatModelLabel(model, reasoningEffort)}\` |`,
    `| sandbox | \`${sandbox || "(inherited)"}\` |`,
    "",
    "## Input Prompt",
    "",
    markdownFence(promptText || "(none — built-in scoped review)", "text"),
    "",
    "## Execution Trace",
    "",
  ].join("\n");

  let mdWriteChain = fs
    .writeFile(mdPath, initialMarkdown, "utf8")
    .catch((err) => logError(`Failed to initialize log file: ${err.message}`));

  const enqueueMdAppend = (chunk) => {
    if (!chunk) {
      return;
    }
    mdWriteChain = mdWriteChain
      .then(() => fs.appendFile(mdPath, chunk, "utf8"))
      .catch((err) => logError(`Failed to append log file: ${err.message}`));
  };

  fs.writeFile(jsonPath, JSON.stringify(runRecord, null, 2), "utf8").catch(
    () => {}
  );

  const donePromise = (async () => {
    const state = {
      threadId: "",
      agentMessages: [],
      fileChanges: [],
      usage: null,
      errors: [],
      fallbackStdout: "",
    };

    let stderrText = "";
    let stdoutBuffer = "";
    let timedOut = false;
    let spawnError = "";
    let exitCode = null;

    try {
      await new Promise((resolveRun) => {
        let settled = false;
        const finish = () => {
          if (!settled) {
            settled = true;
            resolveRun();
          }
        };

        const child = spawnCodexProcess(codexBin, args, cwd);

        activeChildren.add(child);

        const timer = setTimeout(() => {
          timedOut = true;
          try {
            child.kill();
          } catch {
            // Ignore kill errors.
          }
          setTimeout(() => {
            activeChildren.delete(child);
            finish();
          }, 2000).unref();
        }, timeoutSec * 1000);
        timer.unref();

        child.on("error", (err) => {
          clearTimeout(timer);
          activeChildren.delete(child);
          spawnError = err.message;
          finish();
        });

        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk) => {
          stdoutBuffer += chunk;
          const lines = stdoutBuffer.split(/\r?\n/);
          stdoutBuffer = lines.pop() ?? "";
          for (const line of lines) {
            parseJsonlLine(line, state, runRecord, enqueueMdAppend);
          }
        });

        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk) => {
          stderrText = appendCappedTail(stderrText, chunk, MAX_STDERR_BYTES);
        });

        child.on("close", (code) => {
          clearTimeout(timer);
          activeChildren.delete(child);
          if (stdoutBuffer.length > 0) {
            parseJsonlLine(stdoutBuffer, state, runRecord, enqueueMdAppend);
            stdoutBuffer = "";
          }
          exitCode = code;
          finish();
        });

        child.stdin.on("error", () => {
          // Process may close stdin early on validation error.
        });
        if (typeof stdinText === "string" && stdinText.length > 0) {
          child.stdin.write(stdinText);
        }
        child.stdin.end();
      });

      let lastFileText = "";
      if (lastMessageFile && existsSync(lastMessageFile)) {
        try {
          lastFileText = (await fs.readFile(lastMessageFile, "utf8")).trim();
        } catch {
          // Ignore read failure and fall back to stream messages.
        }
      }

      const body =
        lastFileText ||
        (state.agentMessages.length > 0
          ? state.agentMessages[state.agentMessages.length - 1]
          : "") ||
        state.fallbackStdout ||
        stderrText;

      const isError =
        timedOut ||
        Boolean(spawnError) ||
        (exitCode !== null && exitCode !== 0);

      const finishedDate = new Date();
      runRecord.status = isError ? "error" : "completed";
      runRecord.finished_at = finishedDate.toISOString();
      runRecord.duration_ms = Math.max(0, finishedDate.getTime() - startedMs);
      runRecord.session_id = state.threadId || runRecord.session_id;
      runRecord.output = (body || "").trim();
      runRecord.usage = state.usage;
      runRecord.exit_code = exitCode;
      if (timedOut) {
        runRecord.errors.push(`Timed out after ${timeoutSec}s`);
      }
      if (spawnError) {
        runRecord.errors.push(`Failed to start Codex CLI: ${spawnError}`);
      }

      const usageStr = formatUsageString(state.usage);
      const finalMdBlock = [
        "## Final Output",
        "",
        runRecord.output || "(Codex returned no message output.)",
        "",
        "## Summary",
        "",
        `- **status**: \`${runRecord.status}\``,
        `- **session_id**: \`${runRecord.session_id || "(none)"}\``,
        `- **duration_ms**: \`${runRecord.duration_ms}\``,
        `- **exit_code**: \`${exitCode}\``,
        usageStr ? `- **usage**: \`${usageStr}\`` : null,
        runRecord.errors.length > 0
          ? `- **errors**: ${runRecord.errors.join(" | ")}`
          : null,
        "",
      ]
        .filter((l) => l !== null)
        .join("\n");

      enqueueMdAppend(finalMdBlock);
      await mdWriteChain;

      await fs
        .writeFile(jsonPath, JSON.stringify(runRecord, null, 2), "utf8")
        .catch((err) => logError(`Failed to persist run json: ${err.message}`));

      const text = formatCodexResponse({
        runId,
        logFile: mdPath,
        threadId: runRecord.session_id,
        model,
        reasoningEffort,
        body,
        fileChanges: state.fileChanges,
        usage: state.usage,
        errors: state.errors,
        stderrText,
        exitCode,
        timedOut,
        timeoutSec,
        spawnError,
      });

      const finalResult = { text, isError, runRecord };
      cacheCompletedJob(runId, finalResult);
      await pruneOldRunJsonFiles();
      return finalResult;
    } catch (err) {
      const errMessage = err instanceof Error ? err.message : String(err);
      runRecord.status = "error";
      runRecord.finished_at = new Date().toISOString();
      runRecord.duration_ms = Math.max(0, Date.now() - startedMs);
      runRecord.errors.push(errMessage);
      const text = formatCodexResponse({
        runId,
        logFile: mdPath,
        threadId: runRecord.session_id,
        model,
        reasoningEffort,
        body: "",
        fileChanges: runRecord.file_changes,
        usage: runRecord.usage,
        errors: runRecord.errors,
        stderrText: "",
        exitCode: null,
        timedOut: false,
        timeoutSec,
        spawnError: errMessage,
      });
      const finalResult = { text, isError: true, runRecord };
      cacheCompletedJob(runId, finalResult);
      return finalResult;
    } finally {
      activeRuns.delete(runId);
      bgJobs.delete(runId);
      if (lastMessageFile) {
        await fs.unlink(lastMessageFile).catch(() => {});
      }
    }
  })();

  const job = {
    runId,
    runRecord,
    donePromise,
    model,
    reasoningEffort,
  };
  bgJobs.set(runId, job);
  return job;
}

function buildRunningHeartbeatText(job) {
  const startedMs = Date.parse(job.runRecord.started_at || "");
  const elapsedSec = Number.isFinite(startedMs)
    ? Math.max(0, Math.round((Date.now() - startedMs) / 1000))
    : 0;
  return [
    "status: running",
    `run_id: ${job.runId}`,
    `session_id: ${job.runRecord.session_id || "(initializing)"}`,
    `elapsed_sec: ${elapsedSec}`,
    `events_recorded: ${job.runRecord.events.length}`,
    `log_file: ${job.runRecord.log_file}`,
    "",
    `Codex (${formatModelLabel(job.model, job.reasoningEffort)}) is still running in the background. Call \`codex_wait\` with \`run_id: "${job.runId}"\` to continue waiting for completion.`,
  ].join("\n");
}

function buildFinalResponseFromPersisted(persisted) {
  const isError = persisted.status === "error";
  const text = formatCodexResponse({
    runId: persisted.run_id,
    logFile: persisted.log_file,
    threadId: persisted.session_id,
    model: persisted.model,
    reasoningEffort: persisted.reasoning_effort,
    body: persisted.output,
    fileChanges: persisted.file_changes || [],
    usage: persisted.usage,
    errors: persisted.errors || [],
    stderrText: "",
    exitCode: persisted.exit_code ?? (isError ? 1 : 0),
    timedOut: false,
    timeoutSec: persisted.input_args?.timeout_sec || DEFAULT_TIMEOUT_SEC,
    spawnError: "",
  });
  return { text, isError };
}

async function awaitJobWindow(runId, waitSec, includeStructuredUi) {
  const job = bgJobs.get(runId);
  if (!job) {
    const cached = recentCompleted.get(runId);
    if (cached) {
      return {
        text: cached.text,
        isError: cached.isError,
        ...(includeStructuredUi
          ? {
              structuredContent: {
                view: "run",
                run: compactRunForTrajectory(cached.runRecord),
              },
            }
          : {}),
      };
    }
    const persisted = await readRunFile(runId);
    if (persisted) {
      const { text, isError } = buildFinalResponseFromPersisted(persisted);
      return {
        text,
        isError,
        ...(includeStructuredUi
          ? {
              structuredContent: {
                view: "run",
                run: compactRunForTrajectory(persisted),
              },
            }
          : {}),
      };
    }
    throw new Error(`Unknown run_id: ${runId}`);
  }

  let waitTimer = null;
  const raceResult = await Promise.race([
    job.donePromise.then((res) => ({ kind: "done", res })),
    new Promise((resolveWait) => {
      waitTimer = setTimeout(
        () => resolveWait({ kind: "still_running" }),
        waitSec * 1000
      );
      waitTimer.unref();
    }),
  ]);
  if (waitTimer) {
    clearTimeout(waitTimer);
  }

  if (raceResult.kind === "done") {
    const { text, isError, runRecord } = raceResult.res;
    return {
      text,
      isError,
      ...(includeStructuredUi
        ? {
            structuredContent: {
              view: "run",
              run: compactRunForTrajectory(runRecord),
            },
          }
        : {}),
    };
  }

  return {
    text: buildRunningHeartbeatText(job),
    isError: false,
    ...(includeStructuredUi
      ? {
          structuredContent: {
            view: "run",
            run: compactRunForTrajectory(job.runRecord),
          },
        }
      : {}),
  };
}

async function handleCodexExec(args) {
  const prompt = validateNonEmptyString(args.prompt, "prompt");
  const cwd = validateDir(args.cwd, "cwd");
  const sandbox = args.sandbox ?? "workspace-write";
  if (
    !["workspace-write", "read-only", "danger-full-access"].includes(sandbox)
  ) {
    throw new Error(`Invalid sandbox mode: ${sandbox}`);
  }
  const addDirs = validateStringArray(args.add_dirs, "add_dirs").map((dir) =>
    validateDir(dir, "add_dirs")
  );
  const images = validateStringArray(args.images, "images");
  const model = resolveModel(args.model);
  const reasoningEffort = resolveReasoningEffort(args.reasoning_effort);
  const ephemeral = Boolean(args.ephemeral);
  const waitSec = clampWaitSec(args.wait_sec);
  const timeoutSec = clampTimeout(args.timeout_sec);

  const tmpFile = join(tmpdir(), `agy-codex-bridge-${randomUUID()}.txt`);
  const cliArgs = [
    "exec",
    "--json",
    "-o",
    tmpFile,
    "-C",
    cwd,
    "-s",
    sandbox,
    "-c",
    'approval_policy="never"',
  ];

  if (model) {
    cliArgs.push("-m", model);
  }
  if (reasoningEffort) {
    cliArgs.push("-c", `model_reasoning_effort="${reasoningEffort}"`);
  }
  for (const dir of addDirs) {
    cliArgs.push("--add-dir", dir);
  }
  for (const img of images) {
    cliArgs.push("-i", img);
  }
  if (ephemeral) {
    cliArgs.push("--ephemeral");
  }
  if (!hasGitDir(cwd)) {
    cliArgs.push("--skip-git-repo-check");
  }
  cliArgs.push("-");

  const job = await startCodexJob({
    toolName: "codex_exec",
    args: cliArgs,
    cwd,
    sandbox,
    stdinText: prompt,
    displayPrompt: prompt,
    inputArgs: {
      cwd,
      sandbox,
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
      ephemeral,
      add_dirs: addDirs,
      images,
      wait_sec: waitSec,
      timeout_sec: timeoutSec,
    },
    timeoutSec,
    lastMessageFile: tmpFile,
    model,
    reasoningEffort,
  });

  return awaitJobWindow(job.runId, waitSec, true);
}

async function handleCodexResume(args) {
  const sessionId = validateNonEmptyString(args.session_id, "session_id").trim();
  const prompt = validateNonEmptyString(args.prompt, "prompt");
  const hasCwd = typeof args.cwd === "string" && args.cwd.trim().length > 0;
  const cwd = hasCwd ? validateDir(args.cwd, "cwd") : process.cwd();
  const model = resolveModel(args.model);
  const reasoningEffort = resolveReasoningEffort(args.reasoning_effort);
  const waitSec = clampWaitSec(args.wait_sec);
  const timeoutSec = clampTimeout(args.timeout_sec);

  const tmpFile = join(tmpdir(), `agy-codex-bridge-${randomUUID()}.txt`);
  const cliArgs = [
    "exec",
    "resume",
    "--json",
    "-o",
    tmpFile,
    "-c",
    'approval_policy="never"',
  ];

  if (model) {
    cliArgs.push("-m", model);
  }
  if (reasoningEffort) {
    cliArgs.push("-c", `model_reasoning_effort="${reasoningEffort}"`);
  }
  if (!hasCwd) {
    cliArgs.push("--all");
  } else if (!hasGitDir(cwd)) {
    cliArgs.push("--skip-git-repo-check");
  }

  if (sessionId === "last") {
    cliArgs.push("--last", "-");
  } else {
    cliArgs.push(sessionId, "-");
  }

  const job = await startCodexJob({
    toolName: "codex_resume",
    args: cliArgs,
    cwd,
    sandbox: "inherited",
    stdinText: prompt,
    displayPrompt: prompt,
    inputArgs: {
      session_id: sessionId,
      cwd: hasCwd ? cwd : "(all)",
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
      wait_sec: waitSec,
      timeout_sec: timeoutSec,
    },
    timeoutSec,
    lastMessageFile: tmpFile,
    model,
    reasoningEffort,
  });

  return awaitJobWindow(job.runId, waitSec, true);
}

function buildComposedReviewPrompt({ scope, base, commit, customPrompt }) {
  let scopeInstruction = "";
  if (scope === "uncommitted") {
    scopeInstruction =
      "Inspect all uncommitted changes (staged, unstaged, and untracked files via `git status` and `git diff`).";
  } else if (scope === "base") {
    scopeInstruction = `Inspect all changes relative to base branch \`${base}\` (for example via \`git diff ${base}...HEAD\`).`;
  } else if (scope === "commit") {
    scopeInstruction = `Inspect the changes introduced by commit \`${commit}\` (for example via \`git show ${commit}\`).`;
  } else {
    scopeInstruction =
      "Inspect the repository according to the custom review instructions below.";
  }

  return [
    "Perform a strictly read-only code review in this repository. Do not modify any files.",
    scopeInstruction,
    "",
    "Review instructions:",
    customPrompt,
    "",
    "Report concrete bugs, regressions, security/edge-case risks, and missing tests with file paths and line references.",
  ].join("\n");
}

async function handleCodexReview(args) {
  const cwd = validateDir(args.cwd, "cwd");
  const scope = args.scope ?? "uncommitted";
  if (!["uncommitted", "base", "commit", "custom"].includes(scope)) {
    throw new Error(`Invalid review scope: ${scope}`);
  }

  const base = typeof args.base === "string" ? args.base.trim() : "";
  const commit = typeof args.commit === "string" ? args.commit.trim() : "";
  const customPrompt =
    typeof args.prompt === "string" ? args.prompt.trim() : "";
  const model = resolveModel(args.model);
  const reasoningEffort = resolveReasoningEffort(args.reasoning_effort);
  const ephemeral = Boolean(args.ephemeral);
  const waitSec = clampWaitSec(args.wait_sec);
  const timeoutSec = clampTimeout(args.timeout_sec);

  if (scope === "base" && !base) {
    throw new Error("base is required when scope is 'base'.");
  }
  if (scope === "commit" && !commit) {
    throw new Error("commit is required when scope is 'commit'.");
  }
  if (scope === "custom" && !customPrompt) {
    throw new Error("prompt is required when scope is 'custom'.");
  }

  const tmpFile = join(tmpdir(), `agy-codex-bridge-${randomUUID()}.txt`);
  const inputArgs = {
    cwd,
    scope,
    ...(base ? { base } : {}),
    ...(commit ? { commit } : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
    ephemeral,
    wait_sec: waitSec,
    timeout_sec: timeoutSec,
  };

  if (scope !== "custom" && !customPrompt) {
    const cliArgs = [
      "exec",
      "review",
      "--json",
      "-o",
      tmpFile,
      "-c",
      'approval_policy="never"',
      "-c",
      'sandbox_mode="read-only"',
    ];
    if (model) {
      cliArgs.push("-m", model);
    }
    if (reasoningEffort) {
      cliArgs.push("-c", `model_reasoning_effort="${reasoningEffort}"`);
    }
    if (ephemeral) {
      cliArgs.push("--ephemeral");
    }
    if (scope === "uncommitted") {
      cliArgs.push("--uncommitted");
    } else if (scope === "base") {
      cliArgs.push("--base", base);
    } else if (scope === "commit") {
      cliArgs.push("--commit", commit);
    }

    const scopeSummary =
      scope === "uncommitted"
        ? "Built-in `codex exec review --uncommitted`"
        : scope === "base"
          ? `Built-in \`codex exec review --base ${base}\``
          : `Built-in \`codex exec review --commit ${commit}\``;

    const job = await startCodexJob({
      toolName: "codex_review",
      args: cliArgs,
      cwd,
      sandbox: "read-only",
      stdinText: "",
      displayPrompt: scopeSummary,
      inputArgs,
      timeoutSec,
      lastMessageFile: tmpFile,
      model,
      reasoningEffort,
    });
    return awaitJobWindow(job.runId, waitSec, true);
  }

  const composedPrompt = buildComposedReviewPrompt({
    scope,
    base,
    commit,
    customPrompt,
  });
  const cliArgs = [
    "exec",
    "--json",
    "-o",
    tmpFile,
    "-C",
    cwd,
    "-s",
    "read-only",
    "-c",
    'approval_policy="never"',
  ];
  if (model) {
    cliArgs.push("-m", model);
  }
  if (reasoningEffort) {
    cliArgs.push("-c", `model_reasoning_effort="${reasoningEffort}"`);
  }
  if (ephemeral) {
    cliArgs.push("--ephemeral");
  }
  if (!hasGitDir(cwd)) {
    cliArgs.push("--skip-git-repo-check");
  }
  cliArgs.push("-");

  const job = await startCodexJob({
    toolName: "codex_review",
    args: cliArgs,
    cwd,
    sandbox: "read-only",
    stdinText: composedPrompt,
    displayPrompt: composedPrompt,
    inputArgs,
    timeoutSec,
    lastMessageFile: tmpFile,
    model,
    reasoningEffort,
  });
  return awaitJobWindow(job.runId, waitSec, true);
}

async function handleCodexWait(args) {
  const runId = validateNonEmptyString(args.run_id, "run_id").trim();
  const waitSec = clampWaitSec(args.wait_sec);
  return awaitJobWindow(runId, waitSec, false);
}

async function handleCodexInspector(args) {
  const runs = await listAllRuns(50);
  const targetId =
    typeof args.run_id === "string" && args.run_id.trim()
      ? args.run_id.trim()
      : runs[0]?.run_id || "";
  const selectedRun = targetId
    ? await getRunByIdOrMatch({ run_id: targetId })
    : null;
  const activeCount = runs.filter((r) => r.status === "running").length;
  const summaryText = `Codex Inspector ready (${runs.length} runs, ${activeCount} running). Logs dir: ${LOGS_DIR}`;

  return {
    text: summaryText,
    isError: false,
    structuredContent: {
      view: "inspector",
      runs,
      selectedRun: selectedRun ? compactRunForTrajectory(selectedRun) : null,
      logs_dir: LOGS_DIR,
    },
  };
}

async function handleAppListRuns(args) {
  const runs = await listAllRuns(args.limit ?? 50);
  return {
    text: JSON.stringify({ runs }),
    isError: false,
    structuredContent: { runs },
  };
}

async function handleAppGetRun(args) {
  const run = await getRunByIdOrMatch({
    run_id: args.run_id,
    match_cwd: args.match_cwd,
    match_prompt_prefix: args.match_prompt_prefix,
  });
  return {
    text: JSON.stringify({ run }),
    isError: false,
    structuredContent: { run },
  };
}

async function callTool(name, rawArgs) {
  const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
  let output;
  if (name === "codex_exec") {
    output = await handleCodexExec(args);
  } else if (name === "codex_resume") {
    output = await handleCodexResume(args);
  } else if (name === "codex_review") {
    output = await handleCodexReview(args);
  } else if (name === "codex_wait") {
    output = await handleCodexWait(args);
  } else if (name === "codex_inspector") {
    output = await handleCodexInspector(args);
  } else if (name === "codex_app_list_runs") {
    output = await handleAppListRuns(args);
  } else if (name === "codex_app_get_run") {
    output = await handleAppGetRun(args);
  } else {
    throw new Error(`Unknown tool: ${name}`);
  }

  const res = {
    content: [{ type: "text", text: output.text }],
    isError: output.isError,
  };
  if (output.structuredContent !== undefined) {
    res.structuredContent = output.structuredContent;
  }
  return res;
}

async function handleReadResource(uri) {
  if (uri !== UI_RESOURCE_URI) {
    return null;
  }
  if (!existsSync(UI_HTML_PATH)) {
    throw new Error(`UI HTML file not found: ${UI_HTML_PATH}`);
  }
  const html = await fs.readFile(UI_HTML_PATH, "utf8");
  return {
    contents: [
      {
        uri: UI_RESOURCE_URI,
        mimeType: UI_MIME_TYPE,
        text: html,
        _meta: {
          ui: {
            prefersBorder: true,
          },
        },
      },
    ],
  };
}

async function handleRequest(msg) {
  const hasId =
    Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
  const method = msg.method;

  if (!hasId) {
    return;
  }

  if (typeof method !== "string") {
    sendError(msg.id, -32600, "Invalid Request");
    return;
  }

  if (method === "initialize") {
    const requestedVersion = msg.params?.protocolVersion;
    sendResult(msg.id, {
      protocolVersion:
        typeof requestedVersion === "string" && requestedVersion.length > 0
          ? requestedVersion
          : DEFAULT_PROTOCOL_VERSION,
      capabilities: {
        tools: {},
        resources: {},
      },
      serverInfo: SERVER_INFO,
    });
    return;
  }

  if (method === "ping") {
    sendResult(msg.id, {});
    return;
  }

  if (method === "tools/list") {
    sendResult(msg.id, { tools: TOOLS });
    return;
  }

  if (method === "resources/list") {
    sendResult(msg.id, {
      resources: [
        {
          uri: UI_RESOURCE_URI,
          name: "Codex Inspector",
          description:
            "Interactive viewer for Codex inputs, live execution trace, and outputs.",
          mimeType: UI_MIME_TYPE,
          _meta: {
            ui: {
              prefersBorder: true,
            },
          },
        },
      ],
    });
    return;
  }

  if (method === "resources/templates/list") {
    sendResult(msg.id, { resourceTemplates: [] });
    return;
  }

  if (method === "resources/read") {
    const uri = msg.params?.uri;
    try {
      const result = await handleReadResource(uri);
      if (!result) {
        sendError(msg.id, -32602, `Unknown resource URI: ${String(uri)}`);
        return;
      }
      sendResult(msg.id, result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendError(msg.id, -32603, `Failed to read resource: ${message}`);
    }
    return;
  }

  if (method === "tools/call") {
    try {
      const result = await callTool(msg.params?.name, msg.params?.arguments);
      sendResult(msg.id, result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendResult(msg.id, {
        content: [{ type: "text", text: `Error: ${message}` }],
        isError: true,
      });
    }
    return;
  }

  sendError(msg.id, -32601, `Method not found: ${method}`);
}

function cleanupChildren() {
  for (const child of activeChildren) {
    try {
      child.kill();
    } catch {
      // Ignore cleanup errors.
    }
  }
  activeChildren.clear();
}

function shutdown(exitCode = 0) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  cleanupChildren();
  process.exit(exitCode);
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

const rl = createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", (line) => {
  if (!line.trim()) {
    return;
  }

  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    sendError(null, -32700, "Parse error");
    return;
  }

  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    sendError(null, -32600, "Invalid Request");
    return;
  }

  handleRequest(msg).catch((err) => {
    logError(
      `Unhandled request error: ${err instanceof Error ? err.stack : String(err)}`
    );
    if (
      Object.prototype.hasOwnProperty.call(msg, "id") &&
      msg.id !== undefined
    ) {
      sendError(msg.id, -32603, "Internal error");
    }
  });
});

rl.on("close", () => {
  shutdown(0);
});
