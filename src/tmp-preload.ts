/**
 * `bunfig.toml`: `[test] preload = ["am-i-done/tmp/preload"]`.
 *
 * At the start of a test run, removes the temp roots of runs that were killed. At the end, removes
 * this run's root and names whatever was still in it: directories a spec made and never disposed.
 * `AM_I_DONE_TMP_STRICT=1` makes that a failure.
 */
import { afterAll } from "bun:test";

import { closeTmpRoot, sweepDeadTmpRoots } from "./tmp.js";

sweepDeadTmpRoots();

afterAll(() => {
  const warning = closeTmpRoot({ strict: process.env["AM_I_DONE_TMP_STRICT"] === "1" });
  if (warning !== undefined) console.warn(warning);
});
