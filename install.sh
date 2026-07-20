#!/usr/bin/env bash
set -euo pipefail

REPO_URL="https://github.com/DanGreinke/pi-command-center.git"
INSTALL_DIR="${PI_CC_DIR:-$HOME/pi-command-center}"
DEST="$HOME/.pi/agent/extensions"

# When piped through curl, BASH_SOURCE[0] is unset or "bash" — detect by checking
# whether the expected source files exist next to this script.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-}")" 2>/dev/null && pwd || true)"

if [ -f "$SCRIPT_DIR/cc-reporter.ts" ] && [ -f "$SCRIPT_DIR/command-center.ts" ]; then
  REPO_DIR="$SCRIPT_DIR"
else
  if [ -d "$INSTALL_DIR/.git" ]; then
    echo "Updating existing repo at $INSTALL_DIR ..."
    git -C "$INSTALL_DIR" pull
  else
    echo "Cloning into $INSTALL_DIR ..."
    git clone "$REPO_URL" "$INSTALL_DIR"
  fi
  REPO_DIR="$INSTALL_DIR"
fi

mkdir -p "$DEST"

for file in cc-reporter.ts command-center.ts cc-supervisor.ts; do
  target="$DEST/$file"
  if [ -e "$target" ] && [ ! -L "$target" ]; then
    echo "Backing up existing $target to $target.bak"
    mv "$target" "$target.bak"
  fi
  ln -sf "$REPO_DIR/$file" "$target"
  echo "Linked $file"
done

chmod +x "$REPO_DIR/bin/cc-status" "$REPO_DIR/bin/cc-picker" "$REPO_DIR/bin/cc-worktree" 2>/dev/null || true

# tmux status-right segment + prefix-a popup picker (design doc Phase 2).
# Scripts are referenced directly from $REPO_DIR — no symlinking needed,
# tmux doesn't have a fixed "look here" directory the way pi does.
if command -v tmux >/dev/null 2>&1; then
  TMUX_CONF="$HOME/.tmux.conf"
  if [ ! -f "$TMUX_CONF" ] && [ -f "$HOME/.config/tmux/tmux.conf" ]; then
    TMUX_CONF="$HOME/.config/tmux/tmux.conf"
  fi

  MARKER="# pi-command-center (managed — see $REPO_DIR/install.sh)"
  if [ -f "$TMUX_CONF" ] && grep -qF "$MARKER" "$TMUX_CONF" 2>/dev/null; then
    echo "tmux.conf already wired up ($TMUX_CONF) — skipping."
  else
    {
      echo ""
      echo "$MARKER"
      echo "set -g status-interval 2"
      echo "set -g status-right '#($REPO_DIR/bin/cc-status #{client_width})'"
      echo "bind-key a run-shell \"$REPO_DIR/bin/cc-picker\""
    } >> "$TMUX_CONF"
    echo "Added status line + prefix-a picker binding to $TMUX_CONF"
    if [ -n "${TMUX:-}" ]; then
      tmux source-file "$TMUX_CONF" && echo "Reloaded tmux config."
    else
      echo "Reload with: tmux source-file $TMUX_CONF (or restart tmux)"
    fi
  fi
else
  echo "tmux not found — skipping status line / picker keybind setup."
fi

echo ""
echo "Done. Restart pi for the extensions to load."
echo "Prefix + a opens the agent picker; the status-right segment shows live status."
echo "Worktree lifecycle:  $REPO_DIR/bin/cc-worktree new|status|done"
echo "  (add $REPO_DIR/bin to your PATH to call it as just 'cc-worktree')"
echo "To update: cd $REPO_DIR && git pull"
