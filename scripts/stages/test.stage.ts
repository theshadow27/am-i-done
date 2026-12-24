import type { Stage } from "am-i-done";

import builtin from "../../src/stages/builtin/test.stage.js";

/** This package holds itself to full line and function coverage (bunfig.toml's threshold). */
export default { ...builtin, args: ["--coverage"] } satisfies Stage;
