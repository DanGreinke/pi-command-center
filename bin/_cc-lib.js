"use strict";
/**
 * Shared helpers for bin/cc-status and bin/cc-center.
 *
 * Deliberately dependency-free (no @earendil-works/pi-tui, no npm install
 * needed) — these run as standalone CommonJS scripts invoked directly by
 * tmux (via `#()` for status-right, `display-popup -E` for the prefix-a
 * popup), completely outside of any pi session.
 *
 * Not executable itself — required by cc-status / cc-center via a relative
 * path, which Node resolves against this file's own location regardless of
 * tmux's current working directory.
 */

const { readdirSync, readFileSync, existsSync, statSync } = require("fs");
const { execFile } = require("child_process");
const { homedir } = require("os");
const { join } = require("path");

const CC_STATE_DIR = join(homedir(), ".pi/agent/cc-state");

// A live agent's reporter heartbeats its state file every ~10s (STATUS_REFRESH_MS
// in cc-reporter.ts). A file not touched within this window belongs to a crashed
// or killed agent whose reporter never ran session_shutdown to delete it — treat
// it as dead. Set to ~3 missed heartbeats to tolerate scheduling jitter. Note we
// deliberately do NOT key liveness off the state's tmuxPane: tmux recycles pane
// ids across server restarts, so a months-old orphan can collide with a live
// pane id (and mislead the picker into a wrong jump).
const HEARTBEAT_STALE_MS = 30 * 1000;

// Written by `cc-worktree status` (Phase 3 — not built yet). Contract:
// { mergedCount: number, updatedAt: string }. Missing/unreadable file just
// means the ⟳ segment is omitted; cc-status never shells out to `gh` itself
// (that would defeat the point of a cheap, pollable status line).
const CC_WORKTREE_CACHE = join(homedir(), ".pi/agent/cc-worktree-status.json");

// Reads the state files, dropping phantoms. The reporter only deletes its state
// file on a clean session_shutdown, so a crashed/killed agent orphans its file
// forever — there was a live example of a 2-month-old orphan. Liveness is by
// heartbeat freshness: a file whose mtime hasn't advanced within
// HEARTBEAT_STALE_MS is a dead agent and is skipped, so it never shows in the
// status line or the picker (which would otherwise offer a stale jump target).
function readStates() {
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
          return []; // mid-write or corrupt — skip rather than crash the status line
        }
      });
  } catch {
    return [];
  }
}

function readMergedCount() {
  try {
    const cache = JSON.parse(readFileSync(CC_WORKTREE_CACHE, "utf8"));
    return typeof cache.mergedCount === "number" ? cache.mergedCount : 0;
  } catch {
    return 0;
  }
}

// Naming precedence per design doc: explicit `/cc-name` override -> worktree
// basename -> branch minus feat/ prefix. The override command doesn't exist
// yet, so this only implements the latter two.
function displayName(state) {
  const base = state.workspace ? state.workspace.split("/").filter(Boolean).pop() : "";
  if (base) return base;
  if (state.branch) return state.branch.replace(/^feat\//, "");
  return "agent";
}

// Buckets a flat state list into the tmux status line's urgency order:
// orchestrator, blocked, error, working, idle.
//
// "done" folds into "idle" here — the status line's glyph legend only has
// four work-state glyphs (▲ ✕ ● ○); the done/idle distinction still lives in
// the /cc overlay and cc-supervisor's tools, where there's room for it.
function classify(states) {
  const buckets = { orchestrator: [], blocked: [], error: [], working: [], idle: [] };
  for (const s of states) {
    if (s.role === "orchestrator") {
      buckets.orchestrator.push(s);
      continue;
    }
    switch (s.status) {
      case "blocked":
        buckets.blocked.push(s);
        break;
      case "error":
        buckets.error.push(s);
        break;
      case "working":
        buckets.working.push(s);
        break;
      default:
        buckets.idle.push(s); // "done", "idle", or a pre-Phase-1 state file with no status field
    }
  }
  for (const key of Object.keys(buckets)) {
    buckets[key].sort((a, b) => displayName(a).localeCompare(displayName(b)));
  }
  return buckets;
}

const CATEGORY_ORDER = ["orchestrator", "blocked", "error", "working", "idle"];

const GLYPH = { orchestrator: "◆", blocked: "▲", error: "✕", working: "●", idle: "○", merged: "⟳" };

// 256-color palette. Shape (glyph) is the primary signal — kept legible
// without color per the design doc's colourblind/palette-safe note — color
// is just reinforcement.
const COLOR = {
  orchestrator: "colour45",
  blocked: "colour214",
  error: "colour196",
  working: "colour112",
  idle: "colour244",
  merged: "colour71",
};

// tmux status-line style directive. Safe to embed in `#()` output — tmux
// expands the whole composed status-right string, so #[...] sequences in
// our stdout are interpreted rather than printed literally.
//
// "blocked" renders as a solid chip (orange background, black text) rather
// than orange foreground — a blocked agent is the one state that needs the
// user's eyes, so it gets the loudest treatment the status line can offer.
function styled(category, text) {
  if (category === "blocked") return `#[bg=${COLOR.blocked},fg=black] ${text} #[default]`;
  return `#[fg=${COLOR[category]}]${text}#[fg=default]`;
}

// ---------------------------------------------------------------------------
// ANSI helpers (for bin/cc-center, which renders to a real terminal rather
// than through tmux's #[] status-line syntax or pi-tui's theme).
// ---------------------------------------------------------------------------

const ANSI_RE = /\x1b\[[0-9;]*m/g;

function stripAnsi(s) {
  return s.replace(ANSI_RE, "");
}

// Visible width ignoring ANSI SGR sequences. The glyphs we use (◆▲✕●○⟳│┌┐└┘─)
// are all single-cell, so plain code-point counting is accurate here.
function visWidth(s) {
  return [...stripAnsi(s)].length;
}

const ansi = {
  reset: (s) => `\x1b[0m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[22m`,
  dim: (s) => `\x1b[2m${s}\x1b[22m`,
  fg256: (n) => (s) => `\x1b[38;5;${n}m${s}\x1b[39m`,
  rgb: (r, g, b) => (s) => `\x1b[38;2;${r};${g};${b}m${s}\x1b[39m`,
  chip256: (n) => (s) => `\x1b[48;5;${n}m\x1b[30m${s}\x1b[39m\x1b[49m`,
};

// 256-color equivalents of COLOR (which stores tmux "colourN" names).
const ANSI_COLOR = {};
for (const [category, colour] of Object.entries(COLOR)) {
  ANSI_COLOR[category] = ansi.fg256(parseInt(colour.replace("colour", ""), 10));
}

// ---------------------------------------------------------------------------
// Text helpers (ported from command-center.ts)
// ---------------------------------------------------------------------------

function relativeTime(isoStr) {
  if (!isoStr) return "unknown";
  const diffMs = Date.now() - new Date(isoStr).getTime();
  if (diffMs < 0) return "just now";
  const secs = Math.floor(diffMs / 1000);
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  return `${Math.floor(mins / 60)}h ago`;
}

function truncate(text, maxWidth) {
  if (maxWidth <= 0) return "";
  if ([...text].length <= maxWidth) return text;
  return [...text].slice(0, Math.max(0, maxWidth - 1)).join("") + "…";
}

function stripMarkdown(text) {
  return text
    .replace(/#{1,6}\s+/g, "")
    .replace(/\*{1,2}([^*]+)\*{1,2}/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\n+/g, " ")
    .trim();
}

// ---------------------------------------------------------------------------
// Batched git/PR enrichment (ported from command-center.ts Phase 4).
// Two `git for-each-ref` per repo give every branch's sha/upstream/ahead/
// subject at once; one cached `gh pr list` per repo supplies PR state.
// ---------------------------------------------------------------------------

const HEADS_FMT = "%(refname:short)\t%(objectname:short=7)\t%(upstream:short)\t%(upstream:track)\t%(subject)";
const REMOTES_FMT = "%(refname:short)\t%(objectname:short=7)\t%(subject)";

function execFileP(cmd, args, opts) {
  return new Promise((resolve) => {
    execFile(cmd, args, opts, (err, stdout) => resolve(err ? null : stdout));
  });
}

// `--no-optional-locks` so polling never contends with an agent's own git ops.
async function gitLines(args, cwd) {
  const out = await execFileP("git", ["--no-optional-locks", "-C", cwd, ...args], {
    timeout: 4000,
    maxBuffer: 4 * 1024 * 1024,
  });
  return out ? out.split("\n").filter(Boolean) : [];
}

// Parses `%(upstream:track)` for a branch that HAS an upstream. "[gone]" (the
// upstream was deleted) → null; empty (even with upstream) → 0, NOT null.
function parseAhead(track) {
  if (track.includes("gone")) return null;
  const m = track.match(/ahead (\d+)/);
  return m ? parseInt(m[1], 10) : 0;
}

async function loadRepoRefs(root) {
  const heads = new Map();
  const remotes = new Map();
  const [headsOut, remotesOut] = await Promise.all([
    gitLines(["for-each-ref", "refs/heads/", `--format=${HEADS_FMT}`], root),
    gitLines(["for-each-ref", "refs/remotes/", `--format=${REMOTES_FMT}`], root),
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

// Per-repo PR cache: gh is the slowest tier and must never block a paint.
// Reused while the repo's branch set is unchanged and fresh; a failure keeps
// stale data rather than blanking the PR column.
const PR_TTL_MS = 120000;
const prCache = new Map();

async function fetchPRsForRepo(root, branches, force) {
  const branchKey = [...new Set(branches)].sort().join(",");
  const cached = prCache.get(root);
  if (!force && cached && cached.branchKey === branchKey && Date.now() - cached.fetchedAt < PR_TTL_MS) {
    return cached.prs;
  }
  const prs = new Map();
  const stdout = await execFileP(
    "gh",
    ["pr", "list", "--state", "open", "--json", "number,title,url,headRefName", "--limit", "50"],
    { cwd: root, timeout: 8000 },
  );
  if (stdout === null) {
    return cached ? cached.prs : prs; // gh missing/failed — keep last-known
  }
  try {
    for (const pr of JSON.parse(stdout)) prs.set(pr.headRefName, pr);
    prCache.set(root, { branchKey, prs, fetchedAt: Date.now() });
  } catch {}
  return prs;
}

// Enriches agent objects (needs .repoRoot and .branch) in place with:
// localSha, commitsAhead, remoteSha, lastRemoteCommit, pr.
async function enrichAgents(agents, force) {
  const byRepo = new Map();
  for (const a of agents) {
    if (!a.repoRoot) continue;
    const list = byRepo.get(a.repoRoot);
    if (list) list.push(a);
    else byRepo.set(a.repoRoot, [a]);
  }
  await Promise.all(
    [...byRepo.entries()].map(async ([root, repoAgents]) => {
      const [refs, prs] = await Promise.all([
        loadRepoRefs(root),
        fetchPRsForRepo(root, repoAgents.map((a) => a.branch).filter(Boolean), force),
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
        if (a.branch && prs.has(a.branch)) a.pr = prs.get(a.branch);
      }
    }),
  );
}

// Parses `git worktree list --porcelain` into [{path, branch}], skipping the
// main working tree and detached/bare entries (same as bin/cc-worktree).
function parseWorktrees(porcelainOut) {
  const trees = [];
  let cur = null;
  for (const line of porcelainOut.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (cur) trees.push(cur);
      cur = { path: line.slice("worktree ".length).trim(), branch: null };
    } else if (line.startsWith("branch ") && cur) {
      cur.branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
    }
  }
  if (cur) trees.push(cur);
  return trees.slice(1).filter((t) => t.branch);
}

module.exports = {
  CC_STATE_DIR,
  CC_WORKTREE_CACHE,
  CATEGORY_ORDER,
  readStates,
  readMergedCount,
  displayName,
  classify,
  GLYPH,
  COLOR,
  styled,
  // ANSI / text helpers
  ansi,
  ANSI_COLOR,
  stripAnsi,
  visWidth,
  relativeTime,
  truncate,
  stripMarkdown,
  // enrichment
  enrichAgents,
  loadRepoRefs,
  fetchPRsForRepo,
  parseWorktrees,
  gitLines,
};
