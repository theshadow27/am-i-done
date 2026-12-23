import { loadConfig } from "../../config.js";
import { REACT_ACT } from "../../output-guard.js";
import { slowFileBudget, withSlowFiles } from "../../slow-files.js";
import type { Stage } from "../../types.js";
import { bunTest, cachedRun, cacheOff, checkCount } from "../bun-test.js";

/**
 * `bun test`. With `[cache] specs = true`, outside CI, with no arguments of its own and no coverage
 * in bunfig.toml, only the specs whose inputs changed since they last passed. Not in pre-commit: a
 * commit should not wait for the suite. A project with no specs fails here, on purpose, cache or not.
 * A project that configures test classes gets a stage per class instead (`../classes/`).
 */
export default {
  id: "test",
  description: "Run the specs with bun test",
  phase: "test",
  modes: ["default", "pre-push", "ci"],
  cores: "max",
  failOnOutput: REACT_ACT,
  command: async (options) => {
    const config = await loadConfig(options.root);
    const off = cacheOff(config, options);
    const run = (paths: readonly string[]) =>
      withSlowFiles(slowFileBudget(config.tests), options, (timed) => bunTest(timed, paths));
    if (off === undefined) return cachedRun(config, options, async (paths) => checkCount(await run(paths), paths));
    const result = await run([]);
    return off === "off" ? result : { ...result, output: `${result.output}\nspec cache ${off}` };
  },
} satisfies Stage;
