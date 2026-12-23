import { describe, expect, it } from "bun:test";

import { processGone } from "./testing.js";

describe("processGone", () => {
  it("says no for a process still running at the limit, and yes once it has ended", async () => {
    const child = Bun.spawn(["sleep", "30"]);
    try {
      expect(await processGone(child.pid, 30)).toBe(false);
    } finally {
      child.kill("SIGKILL");
    }
    expect(await processGone(child.pid)).toBe(true);
  });
});
