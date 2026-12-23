import type { Rule } from "am-i-done";

/**
 * `pkill`, `killall`, `kill -9` and a SIGKILL sent from code end processes by name or without warning. On a machine that also
 * runs another checkout's tests, a watcher, or the person's editor, a name match takes down
 * processes that are not yours, and `-9` gives the victim no chance to clean up. End your own
 * children by pid, or by process group, with a plain SIGTERM first.
 *
 * It reads every text file in `files`, because the mistake lives in shell scripts, hooks and
 * instructions to agents as much as in code. A line that warns against the commands ("never use
 * pkill", "avoid killall", "instead of kill -9") is left alone: it is the line that says the
 * opposite. The test is only whether the line contains one of those words, so a warning that
 * shares a line with a real call is missed. A signal sent from code is caught only as a literal
 * `.kill(pid, 9)` or `.kill(pid, "SIGKILL")`; a signal held in a variable is not.
 *
 * Left alone, because it cannot reach a process that is not yours: a signal through the handle of a
 * child you started (`child.kill("SIGKILL")`), and a process ending itself (`kill -9 $$`,
 * `process.kill(process.pid, "SIGKILL")`). `$$` counts only as the sole target: in a compose file it
 * is an escaped `$`, so `kill -9 $$PID` and `kill -9 $$(lsof -ti:3000)` end something else.
 *
 * This file names the commands in its own comments and patterns, so the rule skips itself.
 */
const OWNER = /(?:^|\/)no-process-kill\.rule\.ts$/;
const KILLERS =
  /\b(?:pkill|killall)\b|\bkill\s+(?:-9|-KILL|-SIGKILL|-s\s+(?:9|KILL|SIGKILL))\b(?!\s+"?\$\$["'`]*\s*(?:$|[;&|),}#]))|\.kill\((?!\s*process\.pid\s*,)[^,()]+,\s*(?:9|["']SIGKILL["'])\s*\)/g;
const WARNING = /\b(?:never|don'?t|do not|avoid|instead of|rather than)\b/i;

export default {
  id: "no-process-kill",
  type: "check",
  category: "conventions",
  files: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs,sh,bash,zsh,md,mdx,json,yml,yaml}"],
  scold: "`pkill`, `killall` and `kill -9` match processes by name and may take down ones that are not yours.",
  guidance: [
    "Keep the pid of what you started (`child.pid`, or `$!` in a shell) and signal that: `kill <pid>`.",
    "To end a child and everything it spawned, start it in its own process group and signal the group.",
    "Send SIGTERM first and escalate only after a grace period; never match by command name.",
  ],
  check(ctx) {
    if (OWNER.test(ctx.file.relativePath)) return ctx.skipped();
    ctx.file.content.split("\n").forEach((text, index) => {
      if (WARNING.test(text)) return;
      for (const match of text.matchAll(KILLERS)) ctx.violated(index + 1, match.index + 1, text.trim());
    });
    return ctx.checked();
  },
} satisfies Rule;
