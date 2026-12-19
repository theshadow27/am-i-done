import { describe, expect, it } from "bun:test";
import { chmodSync, closeSync, existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import {
  closeTmpRoot,
  exclusiveTemp,
  leftovers,
  missingPath,
  pidNamespace,
  removeTmpRoot,
  ROOT_PREFIX,
  sweepDeadTmpRoots,
  tmpBase,
  tmpDir,
  tmpFile,
  tmpRoot,
  tmpScope,
} from "./tmp.js";

describe("tmpDir / tmpFile", () => {
  it("makes a real-path directory under this process's root, removed with its scope", () => {
    let path: string;
    {
      using dir = tmpDir("spec-");
      path = dir.path;
      expect(path.startsWith(`${tmpRoot()}/spec-`)).toBe(true);
      expect(realpathSync(path)).toBe(path);
      writeFileSync(dir.join("a", "..", "b.txt"), "x");
      expect(existsSync(join(path, "b.txt"))).toBe(true);
    }
    expect(existsSync(path)).toBe(false);
  });

  it("is removed by await using too", async () => {
    let path: string;
    {
      await using dir = tmpDir();
      path = dir.path;
    }
    expect(existsSync(path)).toBe(false);
  });

  it("hands out a file path in a directory of its own, without creating the file", async () => {
    let dir: string;
    {
      using file = tmpFile("data.json");
      dir = file.dir.path;
      expect(file.path).toBe(join(dir, "data.json"));
      expect(existsSync(file.path)).toBe(false);
    }
    expect(existsSync(dir)).toBe(false);
    {
      await using file = tmpFile();
      dir = file.dir.path;
      expect(file.path.endsWith("/file")).toBe(true);
    }
    expect(existsSync(dir)).toBe(false);
  });
});

describe("tmpScope", () => {
  it("releases everything, newest first", () => {
    const order: string[] = [];
    const made: string[] = [];
    {
      using scope = tmpScope();
      made.push(scope.dir("a-"), scope.file("f"));
      scope.defer(() => void order.push("deferred"));
      writeFileSync(made[1] as string, "x");
    }
    expect(order).toEqual(["deferred"]);
    expect(made.map((p) => existsSync(p))).toEqual([false, false]);
  });

  it("awaits async cleanups under await using", async () => {
    let done = false;
    {
      await using scope = tmpScope();
      scope.defer(async () => {
        await Bun.sleep(5);
        done = true;
      });
    }
    expect(done).toBe(true);
  });

  it("runs every cleanup when some throw, and throws all their errors after", async () => {
    const ran: string[] = [];
    const sync = () => {
      using scope = tmpScope();
      scope.defer(() => void ran.push("first"));
      scope.defer(() => {
        throw new Error("one");
      });
      scope.defer(() => {
        throw new Error("two");
      });
    };
    expect(sync).toThrow(SuppressedError);
    expect(ran).toEqual(["first"]);
    const released = (async () => {
      await using scope = tmpScope();
      scope.defer(() => void ran.push("async first"));
      scope.defer(async () => {
        throw new Error("three");
      });
    })();
    await expect(released).rejects.toThrow("three");
    expect(ran).toEqual(["first", "async first"]);
  });

  it("refuses an async cleanup under a sync using, after running the rest", () => {
    let rest = false;
    expect(() => {
      using scope = tmpScope();
      scope.defer(() => {
        rest = true;
      });
      scope.defer(async () => {
        throw new Error("never awaited");
      });
    }).toThrow("must be released with `await using`");
    expect(rest).toBe(true);
  });
});

describe("missingPath", () => {
  it("passes when nothing was created there, and throws when something was", () => {
    {
      using missing = missingPath();
      expect(missing.path.endsWith("must-not-exist")).toBe(true);
    }
    let path = "";
    expect(() => {
      using missing = missingPath("x");
      path = missing.path;
      writeFileSync(missing.path, "oops");
    }).toThrow("was created, and must not have been");
    expect(existsSync(path)).toBe(false);
  });
});

describe("tmpRoot / leftovers / removeTmpRoot", () => {
  it("names what scopes left behind, and is made again after removal", () => {
    const first = tmpRoot();
    expect(first.split("/").pop()).toMatch(new RegExp(`^${ROOT_PREFIX}${process.pid}(n\\d+)?-`));
    const stray = tmpDir("stray-");
    expect(leftovers()).toContain(basename(stray.path));
    removeTmpRoot();
    expect(existsSync(first)).toBe(false);
    expect(leftovers()).toEqual([]);
    expect(tmpRoot()).not.toBe(first);
  });

  it("lives under TMPDIR, resolved", () => {
    const saved = process.env["TMPDIR"];
    using dir = tmpDir();
    process.env["TMPDIR"] = dir.path;
    try {
      expect(tmpBase()).toBe(dir.path);
    } finally {
      if (saved === undefined) delete process.env["TMPDIR"];
      else process.env["TMPDIR"] = saved;
    }
  });
});

describe("sweepDeadTmpRoots", () => {
  const roots = (base: string, names: string[]) => {
    for (const name of names) mkdirSync(join(base, name, "inner"), { recursive: true });
  };

  it("removes the roots of dead processes in this namespace, and nothing else", () => {
    using base = tmpDir("base-");
    const ns = "42";
    roots(base.path, [
      `${ROOT_PREFIX}100-a`,
      `${ROOT_PREFIX}100n42-b`,
      `${ROOT_PREFIX}100n7-c`,
      `${ROOT_PREFIX}200-d`,
      `${ROOT_PREFIX}300-e`,
      "other-100-f",
    ]);
    const removed = sweepDeadTmpRoots(base.path, { alive: (pid) => pid === 200, self: 300, namespace: ns });
    expect(removed).toEqual([`${ROOT_PREFIX}100n42-b`]);
    const without = sweepDeadTmpRoots(base.path, { alive: () => false, self: 300, namespace: undefined });
    expect(without).toEqual([`${ROOT_PREFIX}100-a`, `${ROOT_PREFIX}200-d`]);
  });

  it("judges liveness for real: a reaped child is dead, pid 1 is alive", async () => {
    using base = tmpDir("base-");
    const child = Bun.spawn(["true"]);
    await child.exited;
    roots(base.path, [`${ROOT_PREFIX}${child.pid}-dead`, `${ROOT_PREFIX}1-init`]);
    expect(sweepDeadTmpRoots(base.path, { namespace: undefined })).toEqual([`${ROOT_PREFIX}${child.pid}-dead`]);
  });

  it("skips what it cannot remove, and a base that does not exist", () => {
    using base = tmpDir("base-");
    roots(base.path, [`${ROOT_PREFIX}100-locked`]);
    chmodSync(base.path, 0o500);
    try {
      expect(sweepDeadTmpRoots(base.path, { alive: () => false, namespace: undefined })).toEqual([]);
    } finally {
      chmodSync(base.path, 0o700);
    }
    expect(sweepDeadTmpRoots(join(base.path, "missing"))).toEqual([]);
  });
});

describe("across processes", () => {
  const TMP = join(import.meta.dir, "tmp.ts");
  /** A child that makes a temp dir it never disposes, prints its path, then exits or kills itself. */
  const child = async (base: string, ending: string) => {
    const script = `import { tmpDir } from ${JSON.stringify(TMP)}; console.log(tmpDir("leak-").path); ${ending}`;
    const proc = Bun.spawn(["bun", "-e", script], { env: { ...process.env, TMPDIR: base }, stdout: "pipe" });
    const path = (await new Response(proc.stdout).text()).trim();
    await proc.exited;
    return path;
  };

  it("a process that exits takes its root with it", async () => {
    using base = tmpDir("base-");
    const path = await child(base.path, "");
    expect(path.startsWith(base.path)).toBe(true);
    expect(existsSync(path)).toBe(false);
  });

  it("a killed process's root is reaped by the next sweep", async () => {
    using base = tmpDir("base-");
    const path = await child(base.path, 'process.kill(process.pid, "SIGKILL");');
    expect(existsSync(path)).toBe(true);
    expect(sweepDeadTmpRoots(base.path)).toHaveLength(1);
    expect(existsSync(path)).toBe(false);
  });
});

describe("closeTmpRoot", () => {
  it("removes the root, and names leftovers as a warning or, when strict, a failure", () => {
    expect(closeTmpRoot({ strict: false })).toBeUndefined();
    const stray = tmpDir("stray-");
    expect(closeTmpRoot({ strict: false })).toBe(
      `am-i-done/tmp: 1 temp dir(s) outlived their scope (${basename(stray.path)}): create them with \`using\``,
    );
    expect(existsSync(stray.path)).toBe(false);
    tmpDir("stray-");
    expect(() => closeTmpRoot({ strict: true })).toThrow("outlived their scope");
  });
});

describe("pidNamespace", () => {
  it("is the namespace id on Linux and absent elsewhere", () => {
    const ns = pidNamespace();
    if (process.platform === "linux") expect(ns).toMatch(/^\d+$/);
    else expect(ns).toBeUndefined();
  });

  it("is absent where the namespace link is", () => {
    expect(pidNamespace("/nonexistent/ns/pid")).toBeUndefined();
  });
});

describe("exclusiveTemp", () => {
  it("creates a new file in the given directory and refuses to replace one", () => {
    using dir = tmpDir("excl-");
    const made = exclusiveTemp(dir.path, "cache-");
    expect(made.path.startsWith(dir.path)).toBe(true);
    expect(existsSync(made.path)).toBe(true);
    closeSync(made.fd);
    const again = exclusiveTemp(dir.path, "cache-");
    expect(again.path).not.toBe(made.path);
    closeSync(again.fd);
  });
});
