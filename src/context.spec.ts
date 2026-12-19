import { describe, expect, it } from "bun:test";

import { detectContext } from "./context.js";

describe("detectContext", () => {
  it.each([
    [{}, "sh"],
    [{ CI: "true" }, "ci"],
    [{ CI: "false" }, "sh"],
    [{ GITHUB_ACTIONS: "true", CLAUDECODE: "1" }, "ci"],
    [{ CLAUDECODE: "1" }, "ai"],
    [{ AGENT: "0" }, "sh"],
    [{ CLAUDECODE: "1", AM_I_DONE_AI: "0" }, "sh"],
    [{ AM_I_DONE_AI: "1" }, "ai"],
  ] as const)("%o is %s", (env, context) => {
    expect(detectContext(env)).toBe(context);
  });
});
