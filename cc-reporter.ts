/**
 * Command Center Reporter
 *
 * Companion extension that runs in every pi instance and writes real-time state
 * to ~/.pi/agent/cc-state/ so the command center can display agent status.
 *
 * Install alongside command-center.ts in ~/.pi/agent/extensions/
 *
 * Commands:
 *   /cc-ticket PROJ-123  — Associate a Jira ticket with this workspace
 *   /cc-ticket           — Clear the Jira ticket association
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execSync } from "child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "fs";
import { homedir } from "os";
import { basename, join } from "path";

function getTmuxWindowId(): string | undefined {
  try {
    const id = execSync("tmux display-message -p '#{window_id}'", { encoding: "utf8", timeout: 2000, stdio: "pipe" }).trim();
    return id || undefined;
  } catch {
    return undefined;
  }
}

const CC_STATE_DIR = join(homedir(), ".pi/agent/cc-state");
const CC_CONFIG_DIR = join(homedir(), ".pi/agent/cc-config");
const CC_INBOX_DIR = join(homedir(), ".pi/agent/cc-inbox");

// Phase 1 status heuristic thresholds.
//
// pi exposes no permission/tool-approval event to extensions — the built-in
// approval prompt runs *inside* the tool's own execute(), between the
// `tool_execution_start` and `tool_execution_end` extension events (verified
// against pi-agent-core's agent-loop.js). So an extension cannot tell "parked
// at a permission prompt" apart from "running a silent long tool": both look
// like isStreaming=true with no further events.
//
// What we CAN do is refresh `lastActivity` on every real sign of progress —
// `message_update` (model tokens) and `tool_execution_update` (streamed tool
// output). Then "isStreaming but stale > 60s" means genuinely nothing is
// happening: a permission prompt (silent, waiting on the user) or a hung
// provider — both worth surfacing as "blocked". A build that prints output, or
// a model that's still thinking, keeps refreshing and stays "working".
//
// Residual false positive, accepted: a tool that runs > 60s while emitting no
// output at all (a bare `sleep`, a silent compile) reads "blocked". Rare in
// practice, and self-corrects the moment the tool finishes. We deliberately do
// NOT force `toolInFlight > 0` to "working" — that would fix the silent-tool
// case but regress the far more valuable permission-prompt case back to a false
// "working". `toolInFlight` is still tracked and written to state for the
// overlay / debugging; it just doesn't override staleness here.
const BLOCKED_STALE_MS = 60 * 1000; // streaming but no progress this long → blocked (prompt or hang)
const DONE_WINDOW_MS = 2 * 60 * 1000; // recently finished vs. truly idle
const STATUS_REFRESH_MS = 10 * 1000; // repaint status on a timer even with no new pi events (see statusPoller below)
const ACTIVITY_WRITE_THROTTLE_MS = 2000; // cap state-file writes from high-frequency progress events

type CCStatus = "blocked" | "working" | "done" | "idle" | "error";
type CCRole = "worker" | "orchestrator";

interface CCState {
  workspace: string;
  branch: string;
  repoRoot: string;
  repoName: string;
  sessionId: string;
  sessionName: string | undefined;
  isStreaming: boolean;
  lastActivity: string;
  lastSummary: string;
  tmuxPane: string | undefined;
  tmuxWindow: string | undefined;
  jiraTicket: string | null;
  status: CCStatus;
  role: CCRole;
  // Count of tools currently executing (parallel tool batches are possible).
  // Observability only — see computeStatus for why it doesn't gate "blocked".
  toolInFlight: number;
}

// Single source of truth for status — every consumer (status line, picker,
// overlay, orchestrator tools) should read `state.status` rather than
// re-deriving it from isStreaming/lastActivity.
function computeStatus(isStreaming: boolean, lastActivity: string): CCStatus {
  const staleMs = lastActivity ? Date.now() - new Date(lastActivity).getTime() : Infinity;
  if (isStreaming) return staleMs > BLOCKED_STALE_MS ? "blocked" : "working";
  return staleMs < DONE_WINDOW_MS ? "done" : "idle";
}

function workspaceKey(cwd: string): string {
  return cwd.replace(/^\//, "").replace(/\//g, "_");
}

function stateFilePath(cwd: string): string {
  return join(CC_STATE_DIR, workspaceKey(cwd) + ".json");
}

function configFilePath(cwd: string): string {
  return join(CC_CONFIG_DIR, workspaceKey(cwd) + ".json");
}

function readConfig(cwd: string): { jiraTicket: string | null } {
  try {
    return JSON.parse(readFileSync(configFilePath(cwd), "utf8"));
  } catch {
    return { jiraTicket: null };
  }
}

function writeConfig(cwd: string, jiraTicket: string | null): void {
  try {
    mkdirSync(CC_CONFIG_DIR, { recursive: true });
    writeFileSync(configFilePath(cwd), JSON.stringify({ jiraTicket }, null, 2));
  } catch {}
}

function getBranch(cwd: string): string {
  try {
    return execSync("git branch --show-current", { cwd, encoding: "utf8", timeout: 2000, stdio: "pipe" }).trim();
  } catch {
    return "";
  }
}

function getRepoRoot(cwd: string): string {
  try {
    return execSync("git rev-parse --show-toplevel", { cwd, encoding: "utf8", timeout: 2000, stdio: "pipe" }).trim();
  } catch {
    return cwd;
  }
}

function getRepoName(cwd: string): string {
  try {
    const out = execSync("git worktree list --porcelain", { cwd, encoding: "utf8", timeout: 2000, stdio: "pipe" });
    const firstWorktreeLine = out.split("\n").find((l) => l.startsWith("worktree "));
    if (firstWorktreeLine) return basename(firstWorktreeLine.slice("worktree ".length).trim());
    return basename(getRepoRoot(cwd));
  } catch {
    return basename(cwd);
  }
}

function stripMarkdown(text: string): string {
  return text
    .replace(/#{1,6}\s+/g, "")
    .replace(/\*{1,2}([^*]+)\*{1,2}/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\n+/g, " ")
    .trim();
}

function extractTextFromMessage(msg: any): string {
  if (msg?.role !== "assistant" || !Array.isArray(msg.content)) return "";
  for (const block of msg.content) {
    if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
      const text = stripMarkdown(block.text);
      if (!text) continue;
      return text.length > 300 ? text.slice(0, 297) + "..." : text;
    }
  }
  return "";
}

function readExistingState(cwd: string): Partial<CCState> | null {
  try {
    const raw = readFileSync(stateFilePath(cwd), "utf8");
    return JSON.parse(raw) as Partial<CCState>;
  } catch {
    return null;
  }
}

function extractLastSummary(messages: any[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const text = extractTextFromMessage(messages[i]);
    if (text) return text;
  }
  return "";
}

export default function ccReporterExtension(pi: ExtensionAPI) {
  let state: CCState | null = null;
  let inboxPoller: ReturnType<typeof setInterval> | null = null;
  let statusPoller: ReturnType<typeof setInterval> | null = null;
  let lastWriteMs = 0;

  function writeState() {
    if (!state) return;
    // Recompute on every write so status is never staler than the fields it's derived from.
    state.status = computeStatus(state.isStreaming, state.lastActivity);
    lastWriteMs = Date.now();
    try {
      mkdirSync(CC_STATE_DIR, { recursive: true });
      writeFileSync(stateFilePath(state.workspace), JSON.stringify(state, null, 2));
    } catch {
      // Non-critical — command center will simply not see this agent
    }
  }

  // Progress heartbeat for high-frequency events (model tokens, streamed tool
  // output). Always advances lastActivity in memory so status is derived from
  // fresh data, but throttles the actual file write — a streaming turn can fire
  // dozens of these per second and we don't want a disk write per token. A
  // status *change* always flushes immediately; steady "working" coalesces.
  function touchActivity() {
    if (!state) return;
    state.isStreaming = true;
    state.lastActivity = new Date().toISOString();
    const changed = computeStatus(state.isStreaming, state.lastActivity) !== state.status;
    if (changed || Date.now() - lastWriteMs >= ACTIVITY_WRITE_THROTTLE_MS) writeState();
  }

  function deleteState() {
    if (!state) return;
    try {
      const path = stateFilePath(state.workspace);
      if (existsSync(path)) unlinkSync(path);
    } catch {
      // Ignore
    }
  }

  pi.on("session_start", async (_event, ctx) => {
    const cwd = ctx.cwd;
    const existing = readExistingState(cwd);
    const config = readConfig(cwd);
    state = {
      workspace: cwd,
      branch: getBranch(cwd),
      repoRoot: getRepoRoot(cwd),
      repoName: getRepoName(cwd),
      sessionId: ctx.sessionManager.getSessionId() ?? "",
      sessionName: pi.getSessionName(),
      isStreaming: false,
      lastActivity: new Date().toISOString(),
      lastSummary: existing?.lastSummary ?? "",
      tmuxPane: process.env.TMUX_PANE,
      tmuxWindow: getTmuxWindowId(),
      jiraTicket: config.jiraTicket,
      status: "done", // placeholder — writeState() recomputes immediately below
      // Phase 5 will use this to replace command-center.ts's myCwd !== workspace
      // filter and add orchestrator-specific tools; for now it's just enough
      // plumbing for cc-status (Phase 2) to render the ◆ orchestrator glyph.
      role: process.env.CC_ROLE === "orchestrator" ? "orchestrator" : "worker",
      toolInFlight: 0,
    };
    writeState();

    // Poll for commands from the supervisor agent
    mkdirSync(CC_INBOX_DIR, { recursive: true });
    const inboxPath = join(CC_INBOX_DIR, workspaceKey(cwd) + ".json");

    function processInbox() {
      if (!existsSync(inboxPath)) return;
      try {
        const raw = readFileSync(inboxPath, "utf8");
        unlinkSync(inboxPath); // consume before injecting to prevent double-delivery
        const { message } = JSON.parse(raw);
        if (typeof message === "string" && message.trim()) {
          pi.sendUserMessage(message, {
            deliverAs: state?.isStreaming ? "followUp" : undefined,
          });
        }
      } catch {
        // File already consumed by a concurrent poll tick — ignore
      }
    }

    processInbox(); // handle anything left from a previous crashed session
    if (inboxPoller) clearInterval(inboxPoller); // guard against re-entrant session_start
    inboxPoller = setInterval(processInbox, 500);

    // Heartbeat. Serves two jobs:
    //  1. An agent parked at a permission prompt (or a hung provider) fires no
    //     further pi events, so without a timer "blocked" could go undetected —
    //     this recomputes status on its own clock so it crosses BLOCKED_STALE_MS.
    //  2. It refreshes the file mtime every tick even when nothing changed, which
    //     is how consumers tell a live-but-idle agent from a crashed one: readers
    //     drop any state file whose mtime is older than a few heartbeats (see
    //     HEARTBEAT_STALE_MS in bin/_cc-lib.js). A crashed agent's poller stops,
    //     its file goes stale, and it disappears from the status line / picker.
    // This is a small write every STATUS_REFRESH_MS; the file is tiny.
    if (statusPoller) clearInterval(statusPoller); // guard against re-entrant session_start
    statusPoller = setInterval(() => {
      if (!state) return;
      writeState();
    }, STATUS_REFRESH_MS);
  });

  pi.on("agent_start", async (_event, ctx) => {
    if (!state) return;
    state.branch = getBranch(ctx.cwd);
    state.isStreaming = true;
    state.toolInFlight = 0;
    state.lastActivity = new Date().toISOString();
    writeState();
  });

  pi.on("agent_end", async (event, _ctx) => {
    if (!state) return;
    state.isStreaming = false;
    state.toolInFlight = 0;
    state.lastActivity = new Date().toISOString();
    const summary = extractLastSummary(event.messages);
    if (summary) state.lastSummary = summary;
    writeState();
  });

  pi.on("turn_start", async (_event, _ctx) => {
    if (!state) return;
    state.isStreaming = true;
    state.toolInFlight = 0;
    state.lastActivity = new Date().toISOString();
    writeState();
  });

  pi.on("turn_end", async (event, _ctx) => {
    if (!state) return;
    state.isStreaming = false;
    state.toolInFlight = 0;
    state.lastActivity = new Date().toISOString();
    const summary = extractTextFromMessage(event.message);
    if (summary) state.lastSummary = summary;
    writeState();
  });

  // Streaming progress: model tokens. Each chunk is a heartbeat that keeps the
  // agent "working" rather than drifting to "blocked" while it thinks.
  pi.on("message_start", async (_event, _ctx) => touchActivity());
  pi.on("message_update", async (_event, _ctx) => touchActivity());

  // Tool lifecycle. A tool executing (or awaiting its in-execute approval
  // prompt) increments the in-flight count; streamed tool output is a heartbeat.
  // See computeStatus for why in-flight doesn't itself force "working".
  pi.on("tool_execution_start", async (_event, _ctx) => {
    if (!state) return;
    state.toolInFlight += 1;
    state.isStreaming = true;
    state.lastActivity = new Date().toISOString();
    writeState();
  });

  pi.on("tool_execution_update", async (_event, _ctx) => touchActivity());

  pi.on("tool_execution_end", async (_event, _ctx) => {
    if (!state) return;
    state.toolInFlight = Math.max(0, state.toolInFlight - 1);
    state.lastActivity = new Date().toISOString();
    writeState();
  });

  pi.on("session_shutdown", async (_event, _ctx) => {
    if (inboxPoller) clearInterval(inboxPoller);
    inboxPoller = null;
    if (statusPoller) clearInterval(statusPoller);
    statusPoller = null;
    deleteState();
    state = null;
  });

  pi.registerCommand("cc-ticket", {
    description: "Set or clear the Jira ticket for this workspace in the command center",
    handler: async (args, ctx) => {
      if (!state) {
        ctx.ui.notify("Command center reporter not initialized yet", "error");
        return;
      }
      const ticket = args.trim() || null;
      state.jiraTicket = ticket;
      writeState();
      writeConfig(state.workspace, ticket);
      ctx.ui.notify(ticket ? `Jira ticket set: ${ticket}` : "Jira ticket cleared", "info");
    },
  });
}
