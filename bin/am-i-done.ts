#!/usr/bin/env bun
import { amIDone, runCli } from "../src/cli/am-i-done.ts";
import { init } from "../src/cli/init.ts";

await runCli((argv, io) => (argv[0] === "init" ? init(argv.slice(1), io) : amIDone(argv, io)));
