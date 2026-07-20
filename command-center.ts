/**
 * Command Center — /cc launcher
 *
 * The command center UI lives in bin/cc-center, a standalone tmux popup TUI
 * (also bound to `prefix + a`). This extension just registers /cc as a
 * convenience that opens the same popup from inside a pi session — the old
 * in-pi overlay was retired in favor of the popup, which works even while
 * agents are mid-turn because it runs outside any pi process.
 *
 * Install in ~/.pi/agent/extensions/
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawn } from "child_process";
import { existsSync, realpathSync } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";

const EXT_DIR = join(homedir(), ".pi/agent/extensions");

// Locate bin/cc-center the same way cc-supervisor locates cc-worktree: this
// file is symlinked into the extensions dir, so its realpath points back into
// the repo checkout where bin/ lives.
function findCcCenter(): string | null {
  const candidates: string[] = [];
  if (process.env.PI_CC_DIR) candidates.push(join(process.env.PI_CC_DIR, "bin/cc-center"));
  try {
    candidates.push(join(dirname(realpathSync(join(EXT_DIR, "command-center.ts"))), "bin/cc-center"));
  } catch {}
  candidates.push(join(homedir(), "pi-command-center/bin/cc-center"));
  return candidates.find((c) => existsSync(c)) ?? null;
}

export default function commandCenterExtension(pi: ExtensionAPI) {
  pi.registerCommand("cc", {
    description: "Open the command center popup — view, jump to, create, and tear down agents",
    handler: async (_args, ctx) => {
      if (!process.env.TMUX) {
        ctx.ui.notify("Command center needs tmux (it opens as a tmux popup)", "error");
        return;
      }
      const ccCenter = findCcCenter();
      if (!ccCenter) {
        ctx.ui.notify("Could not locate bin/cc-center — set PI_CC_DIR to the pi-command-center checkout", "error");
        return;
      }
      // -E closes the popup when cc-center exits. The invoking tmux client
      // BLOCKS until the popup is dismissed, so this must be async spawn with
      // no timeout — spawnSync would freeze pi's event loop (and the
      // cc-reporter heartbeat with it) for as long as the popup is open.
      const child = spawn("tmux", ["display-popup", "-E", "-w", "90%", "-h", "80%", ccCenter], {
        stdio: ["inherit", "inherit", "pipe"],
      });
      let stderr = "";
      child.stderr?.on("data", (d) => (stderr += d.toString()));
      child.on("close", (code) => {
        if (code !== 0) {
          ctx.ui.notify(`Could not open popup: ${stderr.trim() || `exit ${code}`}`, "error");
        }
      });
    },
  });
}
