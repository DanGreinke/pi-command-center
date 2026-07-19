"use strict";
/**
 * Shared helpers for bin/cc-status and bin/cc-picker.
 *
 * Deliberately dependency-free (no @earendil-works/pi-tui, no npm install
 * needed) — these run as standalone CommonJS scripts invoked directly by
 * tmux (via `#()` for status-right, `run-shell` for the picker keybind),
 * completely outside of any pi session. See design doc open question #2.
 *
 * Not executable itself — required by cc-status / cc-picker via a relative
 * path, which Node resolves against this file's own location regardless of
 * tmux's current working directory.
 */

const { readdirSync, readFileSync, existsSync } = require("fs");
const { homedir } = require("os");
const { join } = require("path");

const CC_STATE_DIR = join(homedir(), ".pi/agent/cc-state");

// Written by `cc-worktree status` (Phase 3 — not built yet). Contract:
// { mergedCount: number, updatedAt: string }. Missing/unreadable file just
// means the ⟳ segment is omitted; cc-status never shells out to `gh` itself
// (that would defeat the point of a cheap, pollable status line).
const CC_WORKTREE_CACHE = join(homedir(), ".pi/agent/cc-worktree-status.json");

function readStates() {
  if (!existsSync(CC_STATE_DIR)) return [];
  try {
    return readdirSync(CC_STATE_DIR)
      .filter((f) => f.endsWith(".json"))
      .flatMap((f) => {
        try {
          return [JSON.parse(readFileSync(join(CC_STATE_DIR, f), "utf8"))];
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
function styled(category, text) {
  return `#[fg=${COLOR[category]}]${text}#[fg=default]`;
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
};
