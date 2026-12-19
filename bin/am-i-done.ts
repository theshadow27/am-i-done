#!/usr/bin/env bun
import { amIDone, runCli } from "../src/cli/am-i-done.js";
import { doctor } from "../src/cli/doctor.js";
import { init } from "../src/cli/init.js";

await runCli((argv, io) => {
  if (argv[0] === "init") return init(argv.slice(1), io);
  if (argv[0] === "doctor") return doctor(argv.slice(1), io);
  return amIDone(argv, io);
});
