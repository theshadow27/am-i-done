import type { Stage } from "am-i-done";

import sample from "../../samples/stages/specs-ran.stage.js";

/** Runs the whole suite a second time, so in CI only, and only once `test` has passed. */
export default { ...sample, sh: false, ai: false, after: ["test"] } satisfies Stage;
