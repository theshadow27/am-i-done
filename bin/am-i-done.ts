#!/usr/bin/env bun
import { amIDone, runCli } from "../src/cli/am-i-done.js";
import { init } from "../src/cli/init.js";
import { reviewStatus } from "../src/cli/review-status.js";

await runCli((argv, io) => {
  if (argv[0] === "init") return init(argv.slice(1), io);
  if (argv[0] === "review-status") return reviewStatus(argv.slice(1), io);
  return amIDone(argv, io);
});
