import childProcess from "node:child_process";
import dgram from "node:dgram";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import workerThreads from "node:worker_threads";

/**
 * The unit class's I/O fence (`[tests.unit] io_fence = true`): inside `bun test`, what starts a
 * process or opens a socket throws instead.
 *
 * `no-spawn-in-unit-tests` reads the spec; this catches what the spec cannot show: a helper three
 * imports away, a dynamic import, a dependency that phones home. It replaces the functions
 * themselves, in the process the specs run in, before any spec loads. Since nothing is spawned, no
 * child needs fencing: Bun hands a child the environment this process started with, so a fence that
 * let one through could not even mark it.
 *
 * Out of reach: what Bun makes read-only (`Bun.fetch`, `fetch.preconnect`, `new Bun.$.Shell()`; the
 * global `fetch` and `Bun.$` itself are fenced), and Bun's own database and S3 clients, which open
 * their sockets natively.
 */

/** Each object, how its members read in a message, and the members that do I/O. */
type Target = readonly [holder: object, prefix: string, members: readonly string[]];

const CHILD_PROCESS = ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"];

/** The lowest layer JavaScript can reach: `tls`, `http2` and every client go through `net`. */
export const TARGETS: readonly Target[] = [
  [Bun, "Bun.", ["spawn", "spawnSync", "$", "connect", "listen", "serve", "udpSocket", "openInEditor"]],
  [globalThis, "", ["fetch", "WebSocket", "Worker"]],
  [childProcess, "child_process.", CHILD_PROCESS],
  [net.Socket.prototype, "net.Socket.", ["connect"]],
  [net.Server.prototype, "net.Server.", ["listen"]],
  [http.Server.prototype, "http.Server.", ["listen"]],
  // Its own copy since Bun 1.5, inherited from the one above before that.
  [https.Server.prototype, "https.Server.", ["listen"]],
  [dgram.Socket.prototype, "dgram.Socket.", ["bind", "connect", "send"]],
  [workerThreads, "worker_threads.", ["Worker"]],
];

/** Modules whose named imports are copies: an assignment to the module object does not reach them (Bun 1.4.5). */
const COPIED: ReadonlyArray<readonly [name: string, module: object]> = [
  ["node:child_process", childProcess],
  ["node:worker_threads", workerThreads],
];

const refusal = (name: string): string =>
  `${name}: a unit spec starts no process and opens no socket (io_fence in done.toml). ` +
  "Move the spec to the integration class, or test the pure function behind this call; " +
  "a spec that only needs the call to happen replaces it with a mock.";

/** Replace every target. `replaceModule` is `mock.module`. */
export function raiseIoFence(
  targets: readonly Target[],
  replaceModule: (name: string, factory: () => object) => unknown,
): void {
  for (const [holder, prefix, members] of targets) {
    const own = holder as Record<string, object>;
    for (const member of members) {
      const refuse = () => {
        throw new Error(refusal(prefix + member));
      };
      // A proxy keeps what else hangs on the original (`WebSocket.OPEN`, `Bun.$.escape`), and a
      // plain assignment keeps the property writable, so a spec can still mock it.
      own[member] = new Proxy(own[member] as object, { apply: refuse, construct: refuse });
    }
  }
  for (const [name, module] of COPIED) replaceModule(name, () => ({ ...module, default: module }));
}
