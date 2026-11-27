#!/usr/bin/env bun
import { runCli } from "../src/cli/am-i-done.ts";
import { doingItWrong } from "../src/cli/doing-it-wrong.ts";

await runCli(doingItWrong);
