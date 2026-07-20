/**
 * Command Center
 *
 * Opens a TUI overlay showing all running pi agents as scrollable cards.
 * Each card shows workspace, branch, PR, Jira ticket, and recent activity.
 * Requires cc-reporter.ts in the same extensions directory.
 *
 * Install in ~/.pi/agent/extensions/
 *
 * Commands:
 *   /cc  — Open the command center overlay
 *
 * Keyboard shortcuts (inside overlay):
 *   ↑↓     Navigate between agents
 *   Enter  Focus the selected agent's tmux pane
 *   r      Refresh data
 *   q/Esc  Close
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, visibleWidth } from "@earendil-works/pi-tui";
import { execFile, execSync, spawnSync } from "child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "fs";
import { homedir } from "os";
import { basename, join } from "path";
import { promisify } from "util";

const execFileP = promisify(execFile);

const CC_STATE_DIR = join(homedir(), ".pi/agent/cc-state");
const REFRESH_INTERVAL_MS = 5000;
// Fixed lines consumed by header (title + divider) + top padding + footer (divider + hints)
const CHROME_LINES = 6;
const CARD_GAP = 1;

// Computed and written by cc-reporter.ts on every state write — this overlay
// reads it rather than re-deriving it from isStreaming/lastActivity.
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
  status: CCStatus | undefined; // undefined only for state files written before Phase 1
  role: CCRole | undefined; // undefined for pre-Phase-5 files and orphan panes
}

interface PRInfo {
  number: number;
  title: string;
  url: string;
  headRefName: string;
}

interface AgentInfo {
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
  status: CCStatus | undefined; // undefined for orphan (non-pi) tmux panes
  role: CCRole | undefined;
  pr: PRInfo | null;
  isOrphan: boolean;
  commitsAhead: number | null;
  lastRemoteCommit: string;
  remoteSha: string;
  localSha: string;
}

// A live agent's reporter heartbeats its state file every ~10s. A file older
// than a few heartbeats is a crashed/killed agent whose reporter never ran
// session_shutdown to delete it — skip it (kept in sync with bin/_cc-lib.js).
const HEARTBEAT_STALE_MS = 30 * 1000;

function readStateFiles(): CCState[] {
  if (!existsSync(CC_STATE_DIR)) return [];
  const now = Date.now();
  try {
    return readdirSync(CC_STATE_DIR)
      .filter((f) => f.endsWith(".json"))
      .flatMap((f) => {
        const path = join(CC_STATE_DIR, f);
        try {
          if (now - statSync(path).mtimeMs > HEARTBEAT_STALE_MS) return []; // dead agent — orphaned file
          return [JSON.parse(readFileSync(path, "utf8")) as CCState];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

function getTmuxPanes(): Array<{ paneId: string; windowId: string; path: string }> {
  if (!process.env.TMUX) return [];
  try {
    const out = execSync("tmux list-panes -a -F '#{pane_id}:#{window_id}:#{pane_current_path}'", {
      encoding: "utf8",
      timeout: 2000,
      stdio: "pipe",
    }).trim();
    return out
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        // pane_id (%N) and window_id (@N) never contain colons; path follows the second colon
        const first = line.indexOf(":");
        const second = line.indexOf(":", first + 1);
        return {
          paneId: line.slice(0, first),
          windowId: line.slice(first + 1, second),
          path: line.slice(second + 1),
        };
      });
  } catch {
    return [];
  }
}

function getGitBranch(dir: string): string {
  try {
    return execSync("git branch --show-current", { cwd: dir, encoding: "utf8", timeout: 2000, stdio: "pipe" }).trim();
  } catch {
    return "";
  }
}

function getRepoRoot(dir: string): string {
  try {
    return execSync("git rev-parse --show-toplevel", { cwd: dir, encoding: "utf8", timeout: 2000, stdio: "pipe" }).trim();
  } catch {
    return dir;
  }
}

function getRepoName(dir: string): string {
  try {
    const out = execSync("git worktree list --porcelain", { cwd: dir, encoding: "utf8", timeout: 2000, stdio: "pipe" });
    const firstWorktreeLine = out.split("\n").find((l) => l.startsWith("worktree "));
    if (firstWorktreeLine) return basename(firstWorktreeLine.slice("worktree ".length).trim());
    return basename(getRepoRoot(dir));
  } catch {
    return basename(dir);
  }
}

// --- Batched async data layer (design doc Phase 4) -------------------------
//
// The old code ran four synchronous `git` calls per agent plus a synchronous
// `gh` per repo, all on the render thread. This replaces that with:
//   - two `git for-each-ref` per repo (worktrees share the ref store), giving
//     every branch's sha/upstream/ahead-behind/subject in one shot — 24
//     subprocesses for six agents becomes 2;
//   - one async, cached `gh pr list` per repo that never blocks a render.
// Known trade (accepted in the doc): for-each-ref reports branch refs, not
// HEAD, so a detached HEAD / mid-rebase reads stale.

const HEADS_FMT = "%(refname:short)\t%(objectname:short=7)\t%(upstream:short)\t%(upstream:track)\t%(subject)";
const REMOTES_FMT = "%(refname:short)\t%(objectname:short=7)\t%(subject)";

interface HeadRef { sha: string; upstream: string; ahead: number | null; subject: string }
interface RemoteRef { sha: string; subject: string }
interface RepoRefs { heads: Map<string, HeadRef>; remotes: Map<string, RemoteRef> }

// `--no-optional-locks` so polling never contends with an agent's own git ops
// in the same worktree (design doc Phase 4.3).
async function gitLines(args: string[], cwd: string, signal: AbortSignal): Promise<string[]> {
  try {
    const { stdout } = await execFileP("git", ["--no-optional-locks", "-C", cwd, ...args], {
      timeout: 4000,
      signal,
      maxBuffer: 4 * 1024 * 1024,
    });
    return stdout.split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

// Parses `%(upstream:track)` — "[ahead 2, behind 1]", "[ahead 3]", "[behind 1]",
// "[gone]", or "" — for a branch that HAS an upstream (the caller gates on that).
// "[gone]" means the upstream was deleted → null, matching the old
// getCommitsAhead where `@{u}..HEAD` failed. An empty track means the branch is
// even with its upstream → 0 ahead (NOT null — that would drop the "up to date"
// row a synced branch should show).
function parseAhead(track: string): number | null {
  if (track.includes("gone")) return null;
  const m = track.match(/ahead (\d+)/);
  return m ? parseInt(m[1], 10) : 0;
}

async function loadRepoRefs(root: string, signal: AbortSignal): Promise<RepoRefs> {
  const heads = new Map<string, HeadRef>();
  const remotes = new Map<string, RemoteRef>();
  const [headsOut, remotesOut] = await Promise.all([
    gitLines(["for-each-ref", "refs/heads/", `--format=${HEADS_FMT}`], root, signal),
    gitLines(["for-each-ref", "refs/remotes/", `--format=${REMOTES_FMT}`], root, signal),
  ]);
  for (const line of headsOut) {
    const [name, sha, upstream, track, subject] = line.split("\t");
    if (!name) continue;
    heads.set(name, { sha: sha ?? "", upstream: upstream || "", ahead: upstream ? parseAhead(track ?? "") : null, subject: subject ?? "" });
  }
  for (const line of remotesOut) {
    const [name, sha, subject] = line.split("\t");
    if (!name) continue;
    remotes.set(name, { sha: sha ?? "", subject: subject ?? "" });
  }
  return { heads, remotes };
}

// Per-repo PR cache (design doc Phase 4.4): gh is the slowest tier and must
// never block a render. We reuse a cached result while the repo's branch set is
// unchanged and the entry is fresh; a manual refresh forces a refetch, and a gh
// failure keeps any stale cache rather than clobbering it with an empty map.
const PR_TTL_MS = 120_000;
interface PRCacheEntry { branchKey: string; prs: Map<string, PRInfo>; fetchedAt: number }
const prCache = new Map<string, PRCacheEntry>();

async function fetchPRsForRepo(root: string, branches: string[], force: boolean, signal: AbortSignal): Promise<Map<string, PRInfo>> {
  const branchKey = [...new Set(branches)].sort().join(",");
  const cached = prCache.get(root);
  if (!force && cached && cached.branchKey === branchKey && Date.now() - cached.fetchedAt < PR_TTL_MS) {
    return cached.prs;
  }
  const prs = new Map<string, PRInfo>();
  try {
    const { stdout } = await execFileP(
      "gh",
      ["pr", "list", "--state", "open", "--json", "number,title,url,headRefName", "--limit", "50"],
      { cwd: root, timeout: 8000, signal },
    );
    for (const pr of JSON.parse(stdout) as PRInfo[]) prs.set(pr.headRefName, pr);
    prCache.set(root, { branchKey, prs, fetchedAt: Date.now() });
  } catch {
    if (cached) return cached.prs; // gh missing/failed — keep last-known rather than blank the PR column
  }
  return prs;
}

// Enriches base agents in place with local git refs (batched per repo) and PR
// state. Repos are processed in parallel; each agent is matched to its branch.
async function enrichAgents(agents: AgentInfo[], force: boolean, signal: AbortSignal): Promise<void> {
  const byRepo = new Map<string, AgentInfo[]>();
  for (const a of agents) {
    if (!a.repoRoot) continue;
    const list = byRepo.get(a.repoRoot);
    if (list) list.push(a);
    else byRepo.set(a.repoRoot, [a]);
  }
  await Promise.all(
    [...byRepo.entries()].map(async ([root, repoAgents]) => {
      const [refs, prs] = await Promise.all([
        loadRepoRefs(root, signal),
        fetchPRsForRepo(root, repoAgents.map((a) => a.branch).filter(Boolean), force, signal),
      ]);
      for (const a of repoAgents) {
        const head = a.branch ? refs.heads.get(a.branch) : undefined;
        if (head) {
          a.localSha = head.sha;
          if (head.upstream) {
            a.commitsAhead = head.ahead;
            const rem = refs.remotes.get(head.upstream);
            if (rem) {
              a.remoteSha = rem.sha;
              a.lastRemoteCommit = rem.subject;
            }
          }
        }
        if (a.branch && prs.has(a.branch)) a.pr = prs.get(a.branch)!;
      }
    }),
  );
}

// Fast tier (design doc Phase 4): state files + tmux pane map only — cheap
// enough to run on the render thread. Git/PR enrichment is layered on
// asynchronously by enrichAgents so the overlay renders immediately.
function buildBaseAgents(): AgentInfo[] {
  const states = readStateFiles();
  const panes = getTmuxPanes();
  const agents: AgentInfo[] = [];
  const stateByPath = new Map<string, CCState>();

  // Build a live pane→window map so we can resolve window IDs for all agents
  const paneToWindow = new Map<string, string>();
  for (const pane of panes) {
    paneToWindow.set(pane.paneId, pane.windowId);
  }

  for (const state of states) {
    // Phantom (crashed-agent) state files are already dropped in readStateFiles
    // by heartbeat mtime; anything here is a live agent.
    stateByPath.set(state.workspace, state);
    // Prefer live window ID (survives agent restarts without state file updates)
    const tmuxWindow = (state.tmuxPane ? paneToWindow.get(state.tmuxPane) : undefined) ?? state.tmuxWindow;
    agents.push({
      workspace: state.workspace,
      branch: state.branch,
      repoRoot: state.repoRoot,
      repoName: state.repoName ?? getRepoName(state.workspace),
      sessionId: state.sessionId,
      sessionName: state.sessionName,
      isStreaming: state.isStreaming,
      lastActivity: state.lastActivity,
      lastSummary: state.lastSummary,
      tmuxPane: state.tmuxPane,
      tmuxWindow,
      jiraTicket: state.jiraTicket,
      status: state.status ?? "idle",
      role: state.role,
      pr: null,
      isOrphan: false,
      commitsAhead: null,
      lastRemoteCommit: "",
      remoteSha: "",
      localSha: "",
    });
  }

  // Multiple plain (non-pi) tmux panes commonly sit in the same directory
  // (e.g. one for editing, one for running tests) — collapse them to a
  // single orphan card per path rather than one per pane.
  const seenOrphanPaths = new Set<string>();
  for (const pane of panes) {
    if (!stateByPath.has(pane.path)) {
      if (seenOrphanPaths.has(pane.path)) continue;
      seenOrphanPaths.add(pane.path);
      const branch = getGitBranch(pane.path);
      if (!branch) continue;
      const root = getRepoRoot(pane.path);
      agents.push({
        workspace: pane.path,
        branch,
        repoRoot: root,
        repoName: getRepoName(pane.path),
        sessionId: "",
        sessionName: undefined,
        isStreaming: false,
        lastActivity: "",
        lastSummary: "",
        tmuxPane: pane.paneId,
        tmuxWindow: pane.windowId,
        jiraTicket: null,
        status: undefined,
        role: undefined,
        pr: null,
        isOrphan: true,
        commitsAhead: null,
        lastRemoteCommit: "",
        remoteSha: "",
        localSha: "",
      });
    }
  }

  return agents;
}

// --- Helpers ---

function relativeTime(isoStr: string): string {
  if (!isoStr) return "unknown";
  const diffMs = Date.now() - new Date(isoStr).getTime();
  if (diffMs < 0) return "just now";
  const secs = Math.floor(diffMs / 1000);
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  return `${Math.floor(mins / 60)}h ago`;
}

function truncate(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (text.length <= maxWidth) return text;
  return text.slice(0, Math.max(0, maxWidth - 1)) + "…";
}

function padLine(line: string, targetWidth: number): string {
  const vw = visibleWidth(line);
  if (vw < targetWidth) return line + " ".repeat(targetWidth - vw);
  if (vw > targetWidth) return truncate(line, targetWidth);
  return line;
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

// --- Card rendering ---

const LABEL_W = 11;

interface CardRow { label: string; value: string; styleFn?: (s: string) => string }

// Glyphs mirror the ones planned for the Phase 2 tmux status line (bin/cc-status),
// so the vocabulary stays consistent across surfaces.
function statusDisplay(status: CCStatus | undefined, theme: any): string {
  switch (status) {
    case "blocked":
      return theme.fg("warning", "▲ blocked ");
    case "working":
      return theme.fg("warning", "● working ");
    case "done":
      return theme.fg("success", "✓ done ");
    case "error":
      return theme.fg("warning", "✕ error ");
    case "idle":
    default:
      return theme.fg("muted", "○ idle ");
  }
}

function rgb(r: number, g: number, b: number): (s: string) => string {
  return (s: string) => `\x1b[38;2;${r};${g};${b}m${s}\x1b[39m`;
}

// Green → yellow-green → yellow → amber → red as commits pile up
const COMMITS_AHEAD_STYLE: Array<(s: string) => string> = [
  rgb(82,  196, 82),  // 0  — green
  rgb(140, 200, 40),  // 1  — yellow-green
  rgb(180, 188, 10),  // 2  — yellow-green leaning yellow
  rgb(218, 172,  0),  // 3  — yellow
  rgb(228, 110,  0),  // 4  — amber
];
const RED_STYLE = rgb(210, 50, 50); // 5+ — red

function commitsAheadStyleFn(n: number): ((s: string) => string) | undefined {
  if (n < COMMITS_AHEAD_STYLE.length) return COMMITS_AHEAD_STYLE[n];
  return RED_STYLE;
}

function getCardRows(agent: AgentInfo): CardRow[] {
  const rows: CardRow[] = [];
  rows.push({ label: "Worktree", value: basename(agent.workspace) });
  if (agent.lastRemoteCommit) rows.push({ label: "Last push", value: agent.lastRemoteCommit });
  if (agent.commitsAhead !== null) {
    const count = agent.commitsAhead === 0 ? "up to date" : `${agent.commitsAhead} commit${agent.commitsAhead !== 1 ? "s" : ""} ahead`;
    const shas = agent.remoteSha && agent.localSha ? ` - ${agent.remoteSha} > ${agent.localSha}` : "";
    rows.push({ label: "Local", value: count + shas, styleFn: commitsAheadStyleFn(agent.commitsAhead) });
  }
  if (agent.pr) rows.push({ label: "PR", value: `#${agent.pr.number}  ${agent.pr.title}` });
  if (agent.jiraTicket) rows.push({ label: "Jira", value: agent.jiraTicket });
  if (!agent.isOrphan && agent.lastActivity) rows.push({ label: "Last active", value: relativeTime(agent.lastActivity) });
  if (agent.lastSummary) rows.push({ label: "Summary", value: stripMarkdown(agent.lastSummary) });
  return rows;
}

function cardHeight(agent: AgentInfo): number {
  return 2 + getCardRows(agent).length; // 2 = top + bottom border
}

function renderCard(agent: AgentInfo, theme: any, width: number, isSelected: boolean): string[] {
  const lines: string[] = [];
  const innerWidth = width - 2;
  const rows = getCardRows(agent);

  const styleBorder = isSelected
    ? (s: string) => theme.fg("accent", s)
    : (s: string) => theme.fg("dim", s);

  // --- Top border with inline status + repo (branch) ---
  const statusText = agent.isOrphan ? "  " : statusDisplay(agent.status, theme);
  const headerLabel = agent.repoName
    ? agent.branch ? `${agent.repoName} (${agent.branch})` : agent.repoName
    : agent.branch || "(no branch)";
  const headerText = isSelected ? theme.bold(headerLabel) : headerLabel;

  const headerInner = " " + statusText + headerText + " ";
  const dashCount = Math.max(0, innerWidth - visibleWidth(headerInner));
  lines.push(styleBorder("┌") + headerInner + styleBorder("─".repeat(dashCount)) + styleBorder("┐"));

  // --- Inner rows ---
  for (const { label, value, styleFn } of rows) {
    const labelStyled = theme.fg("muted", label.padEnd(LABEL_W));
    const valAvail = Math.max(8, innerWidth - LABEL_W - 3);
    const truncated = truncate(value, valAvail);
    const valueStyled = styleFn ? styleFn(truncated) : truncated;
    const content = "  " + labelStyled + " " + valueStyled;
    const padding = Math.max(0, innerWidth - visibleWidth(content));
    lines.push(styleBorder("│") + content + " ".repeat(padding) + styleBorder("│"));
  }

  // --- Bottom border ---
  lines.push(styleBorder("└") + styleBorder("─".repeat(innerWidth)) + styleBorder("┘"));

  return lines;
}

// --- Scroll helpers ---

function adjustScroll(agents: AgentInfo[], selectedIndex: number, scrollOffset: number, viewportLines: number): number {
  if (agents.length === 0) return 0;
  if (selectedIndex < scrollOffset) return selectedIndex;

  // Check if selected card is past the visible bottom
  let linesUsed = 0;
  let i = scrollOffset;
  while (i < agents.length) {
    const h = cardHeight(agents[i]) + CARD_GAP;
    if (linesUsed + h > viewportLines && i > scrollOffset) break;
    linesUsed += h;
    i++;
  }
  // i is now the first invisible card index
  if (selectedIndex < i) return scrollOffset; // selected is visible, no change

  // Scroll forward: find scrollOffset that makes selected the last visible card
  let newOffset = selectedIndex;
  let budget = viewportLines - cardHeight(agents[selectedIndex]) - CARD_GAP;
  while (newOffset > 0 && budget >= cardHeight(agents[newOffset - 1]) + CARD_GAP) {
    newOffset--;
    budget -= cardHeight(agents[newOffset]) + CARD_GAP;
  }
  return newOffset;
}

// --- Extension ---

export default function commandCenterExtension(pi: ExtensionAPI) {
  pi.registerCommand("cc", {
    description: "Open the command center — view all agent workspaces and statuses",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) {
        ctx.ui.notify("Command center requires interactive mode", "error");
        return;
      }

      mkdirSync(CC_STATE_DIR, { recursive: true });

      await ctx.ui.custom(
        (tui, theme, _kb, done) => {
          const myCwd = ctx.cwd;
          let agents: AgentInfo[] = [];
          let selectedIndex = 0;
          let scrollOffset = 0;
          let refreshTimer: ReturnType<typeof setInterval> | null = null;
          let lastRefreshed = "";
          // Async-refresh bookkeeping (design doc Phase 4.1): a monotonic token so
          // a slow enrichment that resolves after a newer refresh — or after the
          // overlay is disposed — is discarded, and an AbortController so its git/gh
          // subprocesses are actually cancelled rather than left running.
          let refreshToken = 0;
          let currentAbort: AbortController | null = null;
          let disposed = false;

          const viewport = () => (process.stdout.rows ?? 40) - CHROME_LINES;

          async function refresh(force = false) {
            // Fast tier: rebuild from state files + tmux panes and render at once,
            // carrying forward the previous agents' enrichment so cards don't flash
            // empty while the async tier catches up. Hide the host session (myCwd)
            // and the orchestrator (shown as ◆ in the status line, not a worker
            // card) — role-based identity per design doc Phase 5.3.
            const prevByWs = new Map(agents.map((a) => [a.workspace, a]));
            const prevSel = agents[selectedIndex];
            agents = buildBaseAgents().filter((a) => a.workspace !== myCwd && a.role !== "orchestrator");
            for (const a of agents) {
              const p = prevByWs.get(a.workspace);
              if (!p) continue;
              a.pr = p.pr;
              a.commitsAhead = p.commitsAhead;
              a.remoteSha = p.remoteSha;
              a.localSha = p.localSha;
              a.lastRemoteCommit = p.lastRemoteCommit;
            }
            if (prevSel) {
              const idx = agents.findIndex((a) => a.workspace === prevSel.workspace);
              if (idx !== -1) selectedIndex = idx;
            }
            selectedIndex = Math.min(selectedIndex, Math.max(0, agents.length - 1));
            scrollOffset = adjustScroll(agents, selectedIndex, scrollOffset, viewport());
            lastRefreshed = new Date().toLocaleTimeString();
            tui.requestRender();

            // Slow tier: enrich off the render path. Cancel any prior in-flight run.
            currentAbort?.abort();
            const abort = new AbortController();
            currentAbort = abort;
            const token = ++refreshToken;
            const target = agents;
            try {
              await enrichAgents(target, force, abort.signal);
            } catch {
              // aborted or failed — leave the carried-forward data in place
            }
            if (disposed || token !== refreshToken || target !== agents) return;
            scrollOffset = adjustScroll(agents, selectedIndex, scrollOffset, viewport());
            tui.requestRender();
          }

          void refresh();
          refreshTimer = setInterval(() => void refresh(), REFRESH_INTERVAL_MS);

          const component = {
            dispose() {
              disposed = true;
              currentAbort?.abort();
              if (refreshTimer) clearInterval(refreshTimer);
            },

            invalidate() {},

            render(width: number): string[] {
              const viewportLines = (process.stdout.rows ?? 40) - CHROME_LINES;
              const raw: string[] = [];
              const cardWidth = Math.max(width - 2, 20); // 1-space side margins

              // --- Header ---
              const countStr = agents.length > 0
                ? theme.fg("muted", `  ${selectedIndex + 1}/${agents.length}`)
                : "";
              const refreshStr = lastRefreshed
                ? theme.fg("dim", `  ${lastRefreshed}`)
                : "";
              raw.push(theme.bold(theme.fg("accent", " Command Center")) + countStr + refreshStr);
              raw.push(theme.fg("muted", "─".repeat(width)));

              if (agents.length === 0) {
                raw.push("");
                raw.push("  " + theme.fg("muted", "No agents found. Start pi with cc-reporter.ts installed."));
                raw.push("");
                raw.push("  " + theme.fg("dim", "[r] refresh   [q] close"));
                return raw.map((l) => padLine(l, width));
              }

              // --- Cards ---
              raw.push(""); // top padding before first card

              let linesUsed = 0;
              let i = scrollOffset;
              while (i < agents.length) {
                const h = cardHeight(agents[i]);
                if (linesUsed > 0 && linesUsed + h + CARD_GAP > viewportLines) break;

                const cardLs = renderCard(agents[i], theme, cardWidth, i === selectedIndex);
                for (const line of cardLs) {
                  raw.push(" " + line);
                }
                raw.push(""); // gap between cards
                linesUsed += h + CARD_GAP;
                i++;
              }

              // Scroll indicators
              const moreAbove = scrollOffset > 0;
              const moreBelow = i < agents.length;
              if (moreAbove || moreBelow) {
                const above = moreAbove ? `↑ ${scrollOffset} more` : "";
                const below = moreBelow ? `${agents.length - i} more ↓` : "";
                const indicator = [above, below].filter(Boolean).join("   ");
                raw.push("  " + theme.fg("muted", indicator));
              }

              // --- Footer ---
              raw.push(theme.fg("muted", "─".repeat(width)));
              raw.push(
                theme.fg("dim", " [↑↓] navigate   [enter] focus pane   [r] refresh   [q] close"),
              );

              // Pad every line to the full overlay width so no chat text bleeds through
              return raw.map((l) => padLine(l, width));
            },

            handleInput(data: string) {
              if (matchesKey(data, "q") || matchesKey(data, Key.escape)) {
                done(undefined);
                return;
              }
              if (matchesKey(data, "r")) {
                void refresh(true); // manual refresh forces a gh refetch, bypassing the PR cache
                return;
              }
              if (matchesKey(data, Key.up)) {
                if (selectedIndex > 0) {
                  selectedIndex--;
                  scrollOffset = adjustScroll(agents, selectedIndex, scrollOffset, (process.stdout.rows ?? 40) - CHROME_LINES);
                  tui.requestRender();
                }
                return;
              }
              if (matchesKey(data, Key.down)) {
                if (selectedIndex < agents.length - 1) {
                  selectedIndex++;
                  scrollOffset = adjustScroll(agents, selectedIndex, scrollOffset, (process.stdout.rows ?? 40) - CHROME_LINES);
                  tui.requestRender();
                }
                return;
              }
              if (matchesKey(data, Key.enter)) {
                const agent = agents[selectedIndex];
                // switch-client's -t also accepts a pane/window target, in which case
                // it changes session, window, AND pane in one shot — unlike
                // select-window/select-pane, which only affect state within a
                // session and silently no-op when the target lives in a session the
                // client isn't currently attached to.
                const target = agent?.tmuxPane ?? agent?.tmuxWindow;
                if (target) {
                  // switch-client resolves "current client" from the calling process's
                  // own tty — with the default piped stdio there is none, so it always
                  // fails with "no current client". Inherit pi's real pty (this overlay
                  // is itself drawn to it) so tmux can identify which client to move.
                  const result = spawnSync("tmux", ["switch-client", "-t", target], {
                    timeout: 2000,
                    stdio: ["inherit", "inherit", "pipe"],
                  });
                  if (result.error) {
                    ctx.ui.notify(`Could not focus tmux pane: ${result.error.message}`, "error");
                  } else if (result.status !== 0) {
                    const stderr = result.stderr?.toString().trim();
                    ctx.ui.notify(`Could not focus tmux pane: ${stderr || `exit ${result.status}`}`, "error");
                  }
                }
                return;
              }
            },
          };

          return component;
        },
        {
          overlay: true,
          overlayOptions: {
            width: "100%",
            maxHeight: "100%",
            anchor: "center",
          },
        },
      );

    },
  });
}
