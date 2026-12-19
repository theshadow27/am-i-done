import { describe, expect, it } from "bun:test";

import { today } from "./today.js";

describe("today", () => {
  it("is the local calendar date", () => {
    expect(today(new Date(2026, 0, 5, 23, 59))).toBe("2026-01-05");
    expect(today()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
