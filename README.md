# pi-command-center

A [pi coding agent](https://pi.dev/) extension suite that gives you a live command center for all your running agents across tmux sessions, windows, and panes — one popup TUI to see, jump to, create, and tear down agents, plus a supervisor agent that can observe and delegate to them.

## Features

- **`prefix + a`** (or `/cc` inside pi) opens the command center popup: rich cards for every agent — status, branch, PR, unpushed commits, last activity — with arrow-key navigation. Works even mid-turn, since the popup runs outside any pi process
- Distinguishes **blocked** (waiting on a permission/input prompt) from working, done, and idle — not just busy/idle
- Always-visible **tmux status line** segment showing every agent's status, no keypress needed; blocked agents render as a solid orange chip
- **Blocked-agent alerts** — the moment an agent gets stuck waiting on input, a `▲ <name> needs input` message flashes over the status line on every attached client
- Create an agent from the popup (`n`): pick a repo, name the feature, and it makes the branch + worktree + tmux window + agent in one step
- Tear down merged features from the popup (`x`) — verified cleanup, refuses if the PR isn't merged or the tree is dirty
- Color-coded commit status (green → yellow-green → yellow → amber → red)
- **Supervisor agent** — chat with a dedicated pi session that can see all agents and send them instructions
- **Worktree lifecycle** — `cc-worktree new/status/done` from the shell, `/cc-new` / `/cc-done` inside pi, the popup's `n`/`x` keys, and the orchestrator's tools all share one code path

## Requirements

- [pi coding agent](https://pi.dev/) with extension support
- tmux (the popup, status line, and pane navigation all live there)
- Node.js (already required to run pi itself — `bin/cc-status`, `bin/cc-center`, and `bin/cc-worktree` are plain, dependency-free Node scripts)
- `gh` CLI (optional — for PR display; required for `cc-worktree done`'s merged-PR check)

## Installation

### One-liner (recommended)

```bash
curl -fsSL https://raw.githubusercontent.com/DanGreinke/pi-command-center/main/install.sh | bash
```

This clones the repo to `~/pi-command-center`, symlinks all extension files into `~/.pi/agent/extensions/`, and wires the tmux status line + `prefix + a` binding. Restart pi and the extensions load automatically. Re-running the installer upgrades the managed tmux block in place.

### Manual

```bash
git clone https://github.com/DanGreinke/pi-command-center.git ~/pi-command-center
cd ~/pi-command-center && bash install.sh
```

### Updating

```bash
cd ~/pi-command-center && git pull
```

The symlinks pick up changes immediately — no re-install needed. Restart pi to reload the extensions. (Re-run `install.sh` if the tmux wiring changed.)

### Custom install location

Set `PI_CC_DIR` to override the default `~/pi-command-center`:

```bash
PI_CC_DIR=~/code/pi-command-center curl -fsSL https://raw.githubusercontent.com/DanGreinke/pi-command-center/main/install.sh | bash
```

## Usage

### Command center popup (`prefix + a`, or `/cc`)

The popup is a full-screen TUI (`bin/cc-center`) that tmux opens over whatever you're doing — no pi session required, and it works while every agent is mid-turn.

| Key | Action |
|---|---|
| `↑` / `↓` | Navigate between agent cards |
| `Enter` | Jump to that agent's tmux pane (switches session and window as needed) |
| `n` | New agent: pick a repo → type a feature name → branch + worktree + agent |
| `x` | Teardown: pick a feature worktree → verified `cc-worktree done` |
| `r` | Refresh immediately (forces a PR refetch) |
| `q` / `Esc` | Close |

The create flow (`n`) picks from a configured repo list:

```bash
bin/cc-center repos add ~/code/my-repo   # add a repo (defaults to cwd)
bin/cc-center repos list                 # show configured repos
bin/cc-center repos rm ~/code/my-repo    # remove one
```

### Slash commands (inside pi)

| Command | Effect |
|---|---|
| `/cc` | Open the command center popup |
| `/cc-new <feature> [--no-install]` | Branch + worktree + agent for a feature (runs `cc-worktree new` from the session's repo) |
| `/cc-done <feature> [--force]` | Verified teardown of a merged feature (runs `cc-worktree done`) |

### Status line (tmux)

`install.sh` appends a small block to `~/.tmux.conf` (or `~/.config/tmux/tmux.conf`), marked with a `# pi-command-center (managed...)` comment; re-running install replaces it. It adds a status-right segment that refreshes every 2s and lists every agent, most urgent first:

```
◆ cc  ▲ oauth  ✕ csv-export  ● change-calc  ● harness  ○ readme  ⟳ 1 merged
```

| Glyph | Meaning |
|---|---|
| `◆` | Orchestrator session (`CC_ROLE=orchestrator`) |
| `▲` | Blocked — waiting on a permission/input prompt. Rendered as a solid orange chip so it can't hide |
| `✕` | Error |
| `●` | Working |
| `○` | Idle (or done) |
| `⟳ N merged` | Worktrees whose PR has merged and are ready for cleanup — populated by the `cc-worktree status` cache file; the status line itself never calls `gh` |

On a narrow terminal it degrades: full names → glyphs only → per-category counts (`▲1 ✕1 ●2 ○1`).

When an agent *transitions* into blocked, `cc-reporter` also flashes `▲ <name> needs input` over the status line of every attached tmux client for ~4s — so you get an active nudge the moment an agent needs you, wherever you're looking. The chip stays until the agent is unblocked; `prefix + a` → `Enter` jumps you there.

The status line only reads `~/.pi/agent/cc-state/*.json`; it doesn't shell out to `git` or `gh`, so it stays cheap enough to poll every couple of seconds. A crashed agent that never got to delete its state file is filtered out by heartbeat freshness (see [How it works](#how-it-works)), so it won't linger as a phantom entry.

### Worktree lifecycle (`cc-worktree`)

`bin/cc-worktree` is a standalone, dependency-free Node CLI for the one-feature-one-worktree-one-agent workflow. It's usable straight from a shell (add `bin/` to your `PATH`, or call it by full path) and is the single code path wrapped by the popup's `n`/`x` keys, the `/cc-new` / `/cc-done` slash commands, and the orchestrator's tools.

| Command | What it does |
|---|---|
| `cc-worktree new <feature>` | Creates branch `feat/<feature>`, adds a worktree at `~/wt/<feature>` (override with `$CC_WT_DIR`), copies untracked config (`.env` etc.), runs the repo's package install, and opens a `pi` agent in a new tmux window named `<feature>`. Pass `--no-install` to skip the install step. |
| `cc-worktree status` | Prints a per-worktree table (branch, sha, ahead/behind, PR state, live agent status) for the current repo, and writes the `⟳ N merged` cache the status line reads. |
| `cc-worktree done <feature>` | **Verified** cleanup, never an unattended reaper. Refuses unless the PR is `MERGED` (via `gh`), the worktree is clean (no uncommitted or untracked changes), and the agent isn't actively working. Then closes the tmux window, removes the worktree, and deletes the branch with `git branch -d` (never `-D`). The remote branch is left to GitHub's delete-on-merge setting. `--force` skips only the PR-merged gate; the clean-tree gate is never skipped. |

### Orchestrator agent

Start a dedicated pi session with `CC_ROLE=orchestrator` (e.g. as tmux window 0) to act as an always-present orchestrator. It has access to these tools the model can call:

| Tool | What it does |
|---|---|
| `list_agents` | Summarize all running **worker** agents — workspace, branch, status, **PR state**, last activity. The orchestrator session itself is excluded. |
| `get_agent_detail` | Full state for a specific workspace |
| `send_to_agent` | Inject a message into another agent's chat as a user turn |
| `spawn_agent` | Open a pi agent in a new tmux window in an existing directory |
| `create_worktree_agent` | Branch + worktree + agent in one step — wraps `cc-worktree new` |
| `cleanup_worktree` | Verified teardown after a PR merges — wraps `cc-worktree done` |

The worktree tools are thin wrappers over `bin/cc-worktree`, so the orchestrator and a human at the shell share one code path. Orchestrator tools only ever read the structured `cc-state` files — they never scrape another agent's terminal, so a message to a worker arrives as a normal user turn (via the inbox), not a simulated keystroke.

Identity is by the `CC_ROLE` env var: start the orchestrator session with `CC_ROLE=orchestrator` (workers are the default). The reporter tags the state file accordingly, which is how `list_agents` excludes the orchestrator from the worker list, and how the status line gives it the `◆` glyph.

**Example prompts in the orchestrator session:**

- *"What is everyone working on right now, and is anything blocked?"*
- *"Spin up a worktree agent for the oauth-refresh feature and tell it to start on the token store"*
- *"Which branches are merged and ready to clean up? Clean up the ones that are."*

When `send_to_agent` is called, the message is written to a per-workspace inbox file. The target agent's `cc-reporter` picks it up within 500ms and injects it as a new user turn — queued after the current task if the agent is busy.

## How it works

Three extension files are installed:

**`cc-reporter.ts`** runs silently in every pi instance. It listens to pi lifecycle events (`session_start`, `turn_start`, `turn_end`, etc.) and writes a JSON state file to `~/.pi/agent/cc-state/<workspace>.json`. It also polls `~/.pi/agent/cc-inbox/<workspace>.json` every 500ms for incoming supervisor commands, injecting any found message as a user turn via `pi.sendUserMessage()`.

Each state file carries a computed `status`: `blocked`, `working`, `done`, or `idle` (`error` is reserved for future use). pi has no lifecycle event for "an agent is sitting at a permission prompt" — the built-in approval prompt runs *inside* the tool's own execution, so an agent parked there still looks mid-turn (`isStreaming: true`) and is indistinguishable from one running a silent long command. `cc-reporter` infers status from *progress staleness*: it refreshes `lastActivity` on every real sign of work — model tokens (`message_update`) and streamed tool output (`tool_execution_update`) — so `isStreaming` with no progress for over 60 seconds means something is genuinely waiting on a human (or a hung provider) → `blocked`, while a build that prints output or a model that's still thinking stays `working`. On the *transition* into blocked, the reporter flashes a `tmux display-message` alert to every attached client (edge-triggered, so a long block alerts once). A background timer refreshes `status` every 10s even when no new pi event fires, so a stuck agent doesn't stay mislabeled — and doubles as a **heartbeat**: readers treat any state file whose mtime is older than a few heartbeats as a crashed agent and drop it, so orphaned files (from a kill that skipped `session_shutdown`) never linger as phantoms. Every consumer reads the `status` field directly rather than re-deriving it.

**`command-center.ts`** registers `/cc`, which just opens the `bin/cc-center` popup — the old in-pi overlay was retired in favor of the popup, which works even while agents are mid-turn.

**`cc-supervisor.ts`** registers the orchestrator tools — `list_agents`, `get_agent_detail`, `send_to_agent`, `spawn_agent`, `create_worktree_agent`, `cleanup_worktree` — plus the `/cc-new` and `/cc-done` slash commands, in every pi session. The tools are most useful in a session started with `CC_ROLE=orchestrator` but are available everywhere. `list_agents` attaches PR state (best-effort via `gh`) and excludes the orchestrator itself; the worktree tools and slash commands shell out to `bin/cc-worktree` so there's a single lifecycle code path.

**`bin/cc-center`** is the popup TUI tmux binds to `prefix + a` (`display-popup -E`). It reads the same `cc-state` files, batches git enrichment (two `for-each-ref` per repo) with a cached async `gh pr list` per repo, and renders the card dashboard. Its `n`/`x` flows shell out to `bin/cc-worktree`, streaming output into the popup. `cc-center repos add|rm|list` manages the create flow's repo pick list (`~/.pi/agent/cc-repos.json`).

**`bin/cc-worktree`** is a standalone Node CLI (no npm dependencies, no pi dependency) implementing the worktree lifecycle described under [Usage](#worktree-lifecycle-cc-worktree). It's deliberately outside the extensions so it works from a plain shell and can be wrapped verbatim by every other surface — one code path for all of them. It reads the same `cc-state` files to check an agent's status before cleanup and writes the `⟳ merged` cache the status line reads.

**`bin/cc-status`** is a standalone Node script tmux invokes via `#()` in `status-right`. It reads the same `~/.pi/agent/cc-state/*.json` files as everything else through a shared `bin/_cc-lib.js`, so there's one definition of "what does this agent's status mean" across the popup, the status line, and the tools. Setting `CC_ROLE=orchestrator` before starting a pi session marks it as the orchestrator (the `◆` glyph, and exclusion from the worker list). Auto-starting/pinning that session as tmux window 0 is left to your own tmux setup — the extensions don't spawn it for you.
