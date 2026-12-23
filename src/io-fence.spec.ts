import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { raiseIoFence } from "./io-fence.js";
import { tmpDir } from "./tmp.js";

const FENCE = join(import.meta.dir, "io-fence-preload.ts");
const TMP_PRELOAD = join(import.meta.dir, "tmp-preload.ts");

/** What a helper module does on a spec's behalf. Each must be refused by name. */
const PROBES: Array<[probe: string, refused: string]> = [
  ['Bun.spawn(["true"])', "Bun.spawn"],
  ['spawn(["true"])', "Bun.spawn"],
  ['bun.spawnSync(["true"])', "Bun.spawnSync"],
  ["Bun.$`true`", "Bun.$"],
  ["$`true`", "Bun.$"],
  ['(await import("bun")).spawnSync(["true"])', "Bun.spawnSync"],
  ['cp.spawnSync("true")', "child_process.spawnSync"],
  ['cpSpawn("true")', "child_process.spawn"],
  ['bareExec("true")', "child_process.execSync"],
  ['(await import("node:child_process")).execFileSync("true")', "child_process.execFileSync"],
  ['require("child_process").fork("x")', "child_process.fork"],
  // The promise forms keep the original function, which starts its process through Bun.
  ['promisify(cp.exec)("true")', "Bun.spawn"],
  ['promisify(cp.execFile)("true")', "Bun.spawn"],
  // Without a path: should the fence fail, no editor opens.
  ["Bun.openInEditor()", "Bun.openInEditor"],
  ['fetch("http://127.0.0.1:1")', "fetch"],
  ['new WebSocket("ws://127.0.0.1:1")', "WebSocket"],
  ['new Worker("data:text/javascript,")', "Worker"],
  ['new Thread("0", { eval: true })', "worker_threads.Worker"],
  ['Bun.connect({ hostname: "127.0.0.1", port: 1, socket: { data() {} } })', "Bun.connect"],
  ['Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })', "Bun.listen"],
  ["Bun.serve({ port: 0, fetch: () => new Response() })", "Bun.serve"],
  ["Bun.udpSocket({})", "Bun.udpSocket"],
  ['connect(1, "127.0.0.1")', "net.Socket.connect"],
  ["net.createServer().listen(0)", "net.Server.listen"],
  ['tls.connect(1, "127.0.0.1")', "net.Socket.connect"],
  ['http.get("http://127.0.0.1:1")', "net.Socket.connect"],
  ['https.get("https://127.0.0.1:1")', "net.Socket.connect"],
  ["http.createServer().listen(0)", "http.Server.listen"],
  ["https.createServer().listen(0)", "https.Server.listen"],
  ['http2.connect("http://127.0.0.1:1")', "net.Socket.connect"],
  ["http2.createServer().listen(0)", "net.Server.listen"],
  ["http2.createSecureServer({}).listen(0)", "net.Server.listen"],
  ['dgram.createSocket("udp4").bind(0)', "dgram.Socket.bind"],
];

const HELPER = `import * as bun from "bun";
import { $, spawn } from "bun";
import { execSync as bareExec } from "child_process";
import * as cp from "node:child_process";
import { spawn as cpSpawn } from "node:child_process";
import dgram from "node:dgram";
import http from "node:http";
import http2 from "node:http2";
import https from "node:https";
import net, { connect } from "node:net";
import tls from "node:tls";
import { promisify } from "node:util";
import { Worker as Thread } from "node:worker_threads";
export const probes: Array<() => unknown> = [
${PROBES.map(([probe]) => `  async () => ${probe},`).join("\n")}
];
`;

const SPEC = `import { expect, mock, spyOn, test } from "bun:test";
import { probes } from "./helper";
import { tmpDir } from ${JSON.stringify(join(import.meta.dir, "tmp.ts"))};

test("probes", async () => {
  const refused: string[] = [];
  for (const probe of probes) {
    try {
      await probe();
      refused.push("NOT REFUSED: " + probe);
    } catch (error) {
      refused.push((error as Error).message);
    }
  }
  await Bun.write(process.env["OUT"] as string, JSON.stringify(refused));
});
test("a mock still takes the place of what is fenced", async () => {
  const spawned = spyOn(Bun, "spawnSync").mockReturnValue("fake" as never);
  expect(Bun.spawnSync(["true"])).toBe("fake" as never);
  spawned.mockRestore();
  expect(() => Bun.spawnSync(["true"])).toThrow("a unit spec starts no process");
  globalThis.fetch = mock(async () => new Response("ok")) as never;
  expect(await (await fetch("x")).text()).toBe("ok");
});
test("what does no I/O of that kind still works", async () => {
  expect([WebSocket.OPEN, Bun.$.escape("a b")]).toEqual([1, '"a b"']);
  using dir = tmpDir();
  await Bun.write(dir.join("f"), "x");
  expect(await Bun.file(dir.join("f")).text()).toBe("x");
});
test("leaks", () => void tmpDir("lost-"));
`;

describe("the I/O fence", () => {
  it("refuses every way out, however a spec reaches it, beside the temp preload and a reporter", () => {
    using dir = tmpDir("fence-");
    writeFileSync(dir.join("helper.ts"), HELPER);
    writeFileSync(dir.join("a.spec.ts"), SPEC);
    const report = dir.join("junit.xml");
    const out = dir.join("out.json");
    const r = Bun.spawnSync(
      [
        ...["bun", "test", `--preload=${TMP_PRELOAD}`, `--preload=${FENCE}`],
        ...["--reporter=junit", `--reporter-outfile=${report}`, "./a.spec.ts"],
      ],
      { cwd: dir.path, env: { PATH: process.env["PATH"], TMPDIR: dir.path, OUT: out }, stderr: "pipe" },
    );
    const output = r.stderr.toString();
    expect(output).toContain(" 4 pass\n 0 fail");
    expect(r.exitCode).toBe(0);
    const refused = existsSync(out) ? (JSON.parse(readFileSync(out, "utf8")) as string[]) : [];
    expect(refused.map((m) => m.split(": a unit spec starts no process and opens no socket")[0])).toEqual(
      PROBES.map(([, name]) => name),
    );
    expect(output + r.stdout.toString()).toContain("1 temp dir(s) outlived their scope (lost-");
    expect(readFileSync(report, "utf8")).toContain('tests="4"');
  });

  it("says what was called and what to do, and leaves other members alone", () => {
    const holder = { open: Object.assign(() => 1, { VERSION: 2 }), close: () => 3 };
    const replaced = new Map<string, object>();
    raiseIoFence([[holder, "socket.", ["open"]]], (name, factory) => void replaced.set(name, factory()));
    expect(() => holder.open()).toThrow(
      /^socket\.open: a unit spec starts no process.*Move the spec to the integration class/,
    );
    expect([holder.open.VERSION, holder.close()]).toEqual([2, 3]);
    expect([...replaced.keys()]).toEqual(["node:child_process", "node:worker_threads"]);
    expect(replaced.get("node:child_process")).toHaveProperty("default.spawn");
  });
});
