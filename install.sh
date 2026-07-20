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

chmod +x "$REPO_DIR/bin/cc-status" "$REPO_DIR/bin/cc-center" "$REPO_DIR/bin/cc-worktree" 2>/dev/null || true

# tmux status-right segment + prefix-a popup TUI.
# Scripts are referenced directly from $REPO_DIR — no symlinking needed,
# tmux doesn't have a fixed "look here" directory the way pi does.
if command -v tmux >/dev/null 2>&1; then
  TMUX_CONF="$HOME/.tmux.conf"
  if [ ! -f "$TMUX_CONF" ] && [ -f "$HOME/.config/tmux/tmux.conf" ]; then
    TMUX_CONF="$HOME/.config/tmux/tmux.conf"
  fi

  # Strip any previous managed block (marker line + the 3 lines after it) so
  # re-running the installer upgrades the binding instead of keeping a stale
  # one (e.g. the retired cc-picker display-menu binding).
  MARKER_PREFIX="# pi-command-center (managed"
  if [ -f "$TMUX_CONF" ] && grep -qF "$MARKER_PREFIX" "$TMUX_CONF" 2>/dev/null; then
    awk -v m="$MARKER_PREFIX" 'index($0, m) == 1 { skip = 3; next } skip > 0 { skip--; next } { print }' \
      "$TMUX_CONF" > "$TMUX_CONF.tmp" && mv "$TMUX_CONF.tmp" "$TMUX_CONF"
    echo "Removed previous pi-command-center block from $TMUX_CONF"
  fi

  MARKER="$MARKER_PREFIX — see $REPO_DIR/install.sh)"
  {
    echo ""
    echo "$MARKER"
    echo "set -g status-interval 2"
    echo "set -g status-right '#($REPO_DIR/bin/cc-status #{client_width})'"
    echo "bind-key a display-popup -E -w 90% -h 80% \"$REPO_DIR/bin/cc-center\""
  } >> "$TMUX_CONF"
  echo "Added status line + prefix-a command center binding to $TMUX_CONF"
  if [ -n "${TMUX:-}" ]; then
    tmux source-file "$TMUX_CONF" && echo "Reloaded tmux config."
  else
    echo "Reload with: tmux source-file $TMUX_CONF (or restart tmux)"
  fi
else
  echo "tmux not found — skipping status line / popup keybind setup."
fi

echo ""
echo "Done. Restart pi for the extensions to load."
echo "Prefix + a (or /cc inside pi) opens the command center popup."
echo "Configure repos for the popup's create-agent flow:  $REPO_DIR/bin/cc-center repos add <path>"
echo "Worktree lifecycle:  $REPO_DIR/bin/cc-worktree new|status|done  (also /cc-new, /cc-done in pi)"
echo "To update: cd $REPO_DIR && git pull"
