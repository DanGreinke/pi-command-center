/**
 * Command Center Supervisor
 *
 * Registers LLM-callable tools that let a "supervisor" pi session observe all
 * running agents and dispatch messages to them on the user's behalf.
 *
 * Install alongside cc-reporter.ts in ~/.pi/agent/extensions/
 * (Safe to install in all sessions — tools are harmless if unused.)
 *
 * Tools available to the model:
 *   list_agents            — Summarize all running worker agents (+ PR state)
 *   get_agent_detail       — Full state for one agent
 *   send_to_agent          — Inject a message into an agent's chat as a user turn
 *   spawn_agent            — Create a tmux window running pi in an existing dir
 *   create_worktree_agent  — Branch + worktree + agent in one step (wraps cc-worktree new)
 *   cleanup_worktree       — Verified teardown after a PR merges (wraps cc-worktree done)
 *
 * The worktree tools are thin wrappers over bin/cc-worktree — one code path for
 * human and orchestrator (design doc Phase 5.1). Orchestrator tools read
 * structured state files only; they never scrape another agent's terminal.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFile, spawnSync } from "child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "fs";
import { homedir } from "os";
import { basename, dirname, join } from "path";
import { promisify } from "util";
import { Type } from "typebox";

const execFileP = promisify(execFile);

const CC_STATE_DIR = join(homedir(), ".pi/agent/cc-state");
const CC_INBOX_DIR = join(homedir(), ".pi/agent/cc-inbox");
const WT_DIR = process.env.CC_WT_DIR || join(homedir(), "wt");
const EXT_DIR = join(homedir(), ".pi/agent/extensions");

// Keep in sync with bin/_cc-lib.js: a live agent heartbeats its state file
// every ~10s, so a file older than a few heartbeats is a crashed agent whose
// reporter never ran session_shutdown — drop it rather than show a phantom.
const HEARTBEAT_STALE_MS = 30 * 1000;

function workspaceKey(cwd: string): string {
  return cwd.replace(/^\//, "").replace(/\//g, "_");
}

// Locate bin/cc-worktree — the one code path for worktree mutations, shared with
// the human CLI (design doc Phase 5.1). This extension file is symlinked into
// ~/.pi/agent/extensions, so its realpath points back into the repo where bin/
// lives; fall back to $PI_CC_DIR and the default install location.
function findCcWorktree(): string | null {
  const candidates: string[] = [];
  if (process.env.PI_CC_DIR) candidates.push(join(process.env.PI_CC_DIR, "bin/cc-worktree"));
  try {
    candidates.push(join(dirname(realpathSync(join(EXT_DIR, "cc-supervisor.ts"))), "bin/cc-worktree"));
  } catch {}
  candidates.push(join(homedir(), "pi-command-center/bin/cc-worktree"));
  return candidates.find((c) => existsSync(c)) ?? null;
}

// Best-effort PR state for one branch. Never throws — gh may be absent or the
// branch may have no PR; either way we return null and callers show "no PR".
async function prFor(branch: string, cwd: string): Promise<{ state: string; mergeStateStatus?: string; url?: string } | null> {
  if (!branch) return null;
  try {
    const { stdout } = await execFileP("gh", ["pr", "view", branch, "--json", "state,mergeStateStatus,url"], {
      cwd,
      timeout: 6000,
    });
    const j = JSON.parse(stdout);
    return { state: j.state, mergeStateStatus: j.mergeStateStatus, url: j.url };
  } catch {
    return null;
  }
}

// cc-reporter.ts computes and writes `status` ("blocked" | "working" | "done"
// | "idle" | "error") on every state write — it's the single source of
// truth. We only fall back here for state files written before this field
// existed (a stale file from a not-yet-restarted pi session).
function agentStatus(state: any): string {
  return state.status ?? "idle";
}

function readAllStates(): any[] {
  if (!existsSync(CC_STATE_DIR)) return [];
  const now = Date.now();
  try {
    return readdirSync(CC_STATE_DIR)
      .filter((f) => f.endsWith(".json"))
      .flatMap((f) => {
        const path = join(CC_STATE_DIR, f);
        try {
          if (now - statSync(path).mtimeMs > HEARTBEAT_STALE_MS) return []; // dead agent — orphaned file
          return [JSON.parse(readFileSync(path, "utf8"))];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

// The orchestrator manages workers, not itself: exclude role === "orchestrator"
// from the list it reasons over. This replaces the old `myCwd !== workspace`
// self-filter, which was meaningless once the orchestrator runs in its own
// session rather than inside one of the agents (design doc Phase 5.3).
function readWorkerStates(): any[] {
  return readAllStates().filter((s) => s.role !== "orchestrator");
}

function textResult(text: string, details: any) {
  return { content: [{ type: "text" as const, text }], details };
}

function realpathOr(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

function relativeTime(isoStr: string): string {
  if (!isoStr) return "unknown";
  const secs = Math.floor(Math.abs(Date.now() - new Date(isoStr).getTime()) / 1000);
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  return `${Math.floor(mins / 60)}h ago`;
}

export default function ccSupervisorExtension(pi: ExtensionAPI) {
  pi.registerTool({
    name: "list_agents",
    label: "List Agents",
    description:
      "List all running pi worker agents with their current status, branch, PR state, and most recent activity summary. " +
      'status is one of "blocked" (waiting on a permission/input prompt — needs a human), "working", "done" (finished a turn recently), or "idle". ' +
      "pr is the GitHub PR state for the agent's branch (OPEN / MERGED / CLOSED) or null if there is no PR (or gh is unavailable) — use it to answer \"what's ready to merge?\" " +
      "Call this to get an overview of what all agents are working on, or to answer questions like \"who's blocked?\" " +
      "The orchestrator session itself is not listed.",
    parameters: Type.Object({}),

    async execute(_toolCallId, _params, _signal, _onUpdate, _ctx) {
      const states = readWorkerStates();
      if (states.length === 0) {
        return {
          content: [{ type: "text" as const, text: "No worker agent sessions are currently running." }],
          details: [],
        };
      }
      const prs = await Promise.all(states.map((s) => prFor(s.branch, s.workspace)));
      const summaries = states.map((s, i) => ({
        workspace: s.workspace,
        branch: s.branch || "(none)",
        status: agentStatus(s),
        pr: prs[i] ? prs[i]!.state : null,
        prUrl: prs[i]?.url ?? null,
        lastActive: relativeTime(s.lastActivity),
        summary: s.lastSummary || "(no summary yet)",
      }));
      return {
        content: [{ type: "text" as const, text: JSON.stringify(summaries, null, 2) }],
        details: summaries,
      };
    },
  });

  pi.registerTool({
    name: "get_agent_detail",
    label: "Get Agent Detail",
    description:
      "Get full details for a specific agent session. Use list_agents first to get the exact workspace path.",
    parameters: Type.Object({
      workspace: Type.String({ description: "Absolute path to the agent's workspace directory (from list_agents)" }),
    }),

    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const state = readAllStates().find((s) => s.workspace === params.workspace);
      if (!state) {
        return {
          content: [{ type: "text" as const, text: `No running agent found for workspace: ${params.workspace}` }],
          details: null,
        };
      }
      const detail = {
        workspace: state.workspace,
        branch: state.branch || "(none)",
        status: agentStatus(state),
        lastActive: relativeTime(state.lastActivity),
        summary: state.lastSummary || "(no summary yet)",
        sessionId: state.sessionId,
      };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(detail, null, 2) }],
        details: detail,
      };
    },
  });

  pi.registerTool({
    name: "send_to_agent",
    label: "Send to Agent",
    description:
      "Send a message to a specific agent's pi session. The message is injected as a user turn — the agent will receive and respond to it as if the user had typed it. If the agent is currently busy, the message is queued and delivered after it finishes. Use list_agents first to get the workspace path.",
    parameters: Type.Object({
      workspace: Type.String({ description: "Absolute path to the agent's workspace directory (from list_agents)" }),
      message: Type.String({ description: "The message to send to the agent" }),
    }),

    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const states = readAllStates();
      const state = states.find((s) => s.workspace === params.workspace);
      if (!state) {
        return {
          content: [{ type: "text" as const, text: `No running agent found for workspace: ${params.workspace}. Use list_agents to see available workspaces.` }],
          details: { success: false },
        };
      }
      try {
        mkdirSync(CC_INBOX_DIR, { recursive: true });
        writeFileSync(
          join(CC_INBOX_DIR, workspaceKey(params.workspace) + ".json"),
          JSON.stringify({ message: params.message, timestamp: new Date().toISOString(), from: "supervisor" }),
        );
        const busy = agentStatus(state) === "working" || agentStatus(state) === "blocked";
        const status = busy
          ? "Agent is currently busy — message will be delivered after its current task finishes."
          : "Message queued for delivery (arrives within ~500ms).";
        return {
          content: [{ type: "text" as const, text: `Message sent to agent at ${params.workspace}. ${status}` }],
          details: { success: true, queued: busy },
        };
      } catch (err: any) {
        return {
          content: [{ type: "text" as const, text: `Failed to deliver message: ${err?.message ?? err}` }],
          details: { success: false },
        };
      }
    },
  });

  pi.registerTool({
    name: "spawn_agent",
    label: "Spawn Agent",
    description:
      "Create a new tmux window running a pi agent in the given workspace directory. " +
      "Waits up to 10s for the agent to confirm it started. " +
      "After spawning, use send_to_agent to give it an initial task. " +
      "Requires the supervisor to be running inside tmux.",
    parameters: Type.Object({
      workspace: Type.String({ description: "Absolute path to an existing directory to run pi in" }),
      windowName: Type.Optional(Type.String({ description: "Tmux window name (defaults to the directory basename)" })),
    }),

    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      if (!process.env.TMUX) {
        return {
          content: [{ type: "text" as const, text: "Not running inside tmux — cannot spawn a window." }],
          details: { success: false },
        };
      }
      if (!existsSync(params.workspace)) {
        return {
          content: [{ type: "text" as const, text: `Workspace does not exist: ${params.workspace}` }],
          details: { success: false },
        };
      }

      const name = params.windowName ?? basename(params.workspace);
      const result = spawnSync("tmux", ["new-window", "-c", params.workspace, "-n", name, "pi"], { timeout: 5000 });
      if (result.status !== 0) {
        const err = result.stderr?.toString().trim() || "unknown error";
        return {
          content: [{ type: "text" as const, text: `Failed to spawn tmux window: ${err}` }],
          details: { success: false },
        };
      }

      // Poll cc-state for up to 10s waiting for cc-reporter to register the new session
      const expectedPath = join(CC_STATE_DIR, workspaceKey(params.workspace) + ".json");
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        if (existsSync(expectedPath)) {
          return {
            content: [{ type: "text" as const, text: `Agent ready in: ${params.workspace}` }],
            details: { success: true, workspace: params.workspace, confirmed: true },
          };
        }
        await new Promise((r) => setTimeout(r, 500));
      }

      return {
        content: [{ type: "text" as const, text: `Pi is starting in ${params.workspace} — call list_agents in a few seconds to confirm.` }],
        details: { success: true, workspace: params.workspace, confirmed: false },
      };
    },
  });

  pi.registerTool({
    name: "create_worktree_agent",
    label: "Create Worktree Agent",
    description:
      "Create a feature branch + git worktree + pi agent in one step, wrapping `cc-worktree new`. " +
      "Creates branch feat/<feature>, a worktree under ~/wt/<feature>, copies untracked config (.env etc), runs the repo's package install, and opens the agent in a new tmux window. " +
      "After it reports ready, use send_to_agent with the returned workspace to give it its first task. Requires tmux.",
    parameters: Type.Object({
      feature: Type.String({
        description: "Feature slug — becomes branch feat/<feature>, the worktree name, and the tmux window name. Letters, digits, . _ - only (no slashes or spaces).",
      }),
      repo: Type.Optional(
        Type.String({ description: "Absolute path to the source git repo to branch from. Defaults to the orchestrator's own working directory." }),
      ),
      noInstall: Type.Optional(Type.Boolean({ description: "Skip the package install step." })),
    }),

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (!process.env.TMUX) return textResult("Not running inside tmux — cannot open an agent window.", { success: false });
      const cli = findCcWorktree();
      if (!cli) return textResult("Could not locate bin/cc-worktree. Set PI_CC_DIR to the pi-command-center checkout.", { success: false });
      const cwd = params.repo ?? ctx.cwd;
      if (!existsSync(cwd)) return textResult(`Repo path does not exist: ${cwd}`, { success: false });

      const args = [cli, "new", params.feature];
      if (params.noInstall) args.push("--no-install");
      // `new` runs a package install, which can be slow — allow up to 5 minutes.
      const r = spawnSync(process.execPath, args, { cwd, encoding: "utf8", timeout: 300_000 });
      const out = ((r.stdout || "") + (r.stderr || "")).trim();
      if (r.status !== 0) return textResult(`cc-worktree new failed:\n${out}`, { success: false });

      // Poll for the new agent's state file so we can hand back a confirmed workspace.
      const wtPath = realpathOr(join(WT_DIR, params.feature.replace(/^feat\//, "")));
      const expected = join(CC_STATE_DIR, workspaceKey(wtPath) + ".json");
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        if (existsSync(expected)) {
          return textResult(`Agent ready. workspace=${wtPath}\n\n${out}`, { success: true, workspace: wtPath, confirmed: true });
        }
        await new Promise((res) => setTimeout(res, 500));
      }
      return textResult(`Worktree created; agent still starting. workspace=${wtPath}\n\n${out}`, {
        success: true,
        workspace: wtPath,
        confirmed: false,
      });
    },
  });

  // Human-facing slash commands over the same CLI the tools wrap — one code
  // path for shell, popup, slash command, and LLM tool. Async execFile, never
  // spawnSync: `new` can run a minutes-long package install, and a sync wait
  // would freeze this pi process's event loop (including its cc-reporter
  // heartbeat, which would make this agent read as dead in the status line).
  function runWorktreeCommand(subArgs: string[], cwd: string, ctx: any): void {
    const cli = findCcWorktree();
    if (!cli) {
      ctx.ui.notify("Could not locate bin/cc-worktree — set PI_CC_DIR to the pi-command-center checkout", "error");
      return;
    }
    ctx.ui.notify(`cc-worktree ${subArgs.join(" ")} — running…`, "info");
    execFile(
      process.execPath,
      [cli, ...subArgs],
      { cwd, timeout: 300_000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const out = ((stdout || "") + (stderr || "")).trim();
        if (err) {
          ctx.ui.notify(`cc-worktree ${subArgs[0]} failed:\n${out || err.message}`, "error");
        } else {
          ctx.ui.notify(out || `cc-worktree ${subArgs[0]}: done`, "info");
        }
      },
    );
  }

  pi.registerCommand("cc-new", {
    description: "Create a feature branch + worktree + agent (cc-worktree new). Usage: /cc-new <feature> [--no-install]",
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const feature = parts.find((p) => !p.startsWith("-"));
      if (!feature) {
        ctx.ui.notify("Usage: /cc-new <feature> [--no-install]", "error");
        return;
      }
      const cliArgs = ["new", feature];
      if (parts.includes("--no-install")) cliArgs.push("--no-install");
      runWorktreeCommand(cliArgs, ctx.cwd, ctx);
    },
  });

  pi.registerCommand("cc-done", {
    description: "Tear down a merged feature's worktree + branch + agent (cc-worktree done). Usage: /cc-done <feature> [--force]",
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const feature = parts.find((p) => !p.startsWith("-"));
      if (!feature) {
        ctx.ui.notify("Usage: /cc-done <feature> [--force]", "error");
        return;
      }
      const cliArgs = ["done", feature];
      if (parts.includes("--force")) cliArgs.push("--force");
      runWorktreeCommand(cliArgs, ctx.cwd, ctx);
    },
  });

  pi.registerTool({
    name: "cleanup_worktree",
    label: "Cleanup Worktree",
    description:
      "Remove a feature's worktree, branch, and agent after its PR merged, wrapping `cc-worktree done`. " +
      "Verified cleanup, never forced blindly: it refuses unless the PR is MERGED, the worktree is clean (no uncommitted or untracked changes), and the agent isn't actively working. " +
      "The returned message explains any refusal. Requires gh to verify the merge.",
    parameters: Type.Object({
      feature: Type.String({ description: "Feature slug to clean up (the same one passed to create_worktree_agent)." }),
      repo: Type.Optional(
        Type.String({ description: "Absolute path to the source git repo. Defaults to the orchestrator's own working directory." }),
      ),
      force: Type.Optional(Type.Boolean({ description: "Skip only the PR-merged gate. The clean-tree gate is never skipped." })),
    }),

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const cli = findCcWorktree();
      if (!cli) return textResult("Could not locate bin/cc-worktree. Set PI_CC_DIR to the pi-command-center checkout.", { success: false });
      const cwd = params.repo ?? ctx.cwd;
      const args = [cli, "done", params.feature];
      if (params.force) args.push("--force");
      const r = spawnSync(process.execPath, args, { cwd, encoding: "utf8", timeout: 30_000 });
      const out = ((r.stdout || "") + (r.stderr || "")).trim();
      return textResult(out || (r.status === 0 ? "Cleaned up." : "cc-worktree done failed."), { success: r.status === 0 });
    },
  });
}
