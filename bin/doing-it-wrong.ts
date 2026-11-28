#!/usr/bin/env bun
import { runCli } from "../src/cli/am-i-done.js";
import { doingItWrong } from "../src/cli/doing-it-wrong.js";

await runCli(doingItWrong);
