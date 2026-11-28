import { type Stage, spawnCaptured } from "am-i-done";

/**
 * A spec that starts a process and never stops it passes, and the process outlives the run: a dev
 * server holding a port, a watcher, a `sleep` in the background. The next run then fails on the busy
 * port, or the machine slowly fills with strays.
 *
 * `bun test` runs in a process group of its own (`spawnCaptured` makes one), and everything the
 * specs start joins it, including what a shell backgrounds and abandons. A group still alive when
 * `bun test` exits is a leak: this stage fails on it, and `spawnCaptured` ends it either way.
 *
 * Not `bun test --no-orphans`: it ends the children it can see, silently, which tidies the leak
 * this stage exists to report (measured on Bun 1.4.5). Use it where cleanup is all you want.
 *
 * Limits: a process that leaves the group on purpose (`detached: true`, `setsid`) is not seen.
 */
export default {
  id: "zero-orphan-process",
  description: "No process a spec started outlives bun test",
  phase: "test",
  modes: ["default", "pre-push", "ci"],
  cores: "max",
  command: async (options) => {
    const argv = ["bun", "test", ...options.args];
    const r = await spawnCaptured(argv, { cwd: options.root, env: options.env, signal: options.signal });
    const errors: string[] = [];
    if (r.error !== undefined) errors.push(r.error);
    else if (r.code !== 0) errors.push(`exit code ${r.code ?? r.signal}`);
    if (r.leftovers) {
      errors.push(
        "processes started by the specs were still running when bun test exited, and were ended. " +
          "Look for a server that is never closed, a child process that is never awaited or killed, " +
          "or a shell command that backgrounds work with `&`.",
      );
    }
    return { success: errors.length === 0, output: r.output, ...(errors.length > 0 && { error: errors.join("; ") }) };
  },
} satisfies Stage;
