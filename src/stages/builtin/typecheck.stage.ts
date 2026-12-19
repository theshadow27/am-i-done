import { existsSync } from "node:fs";
import { join } from "node:path";

import type { Stage } from "../../types.js";

/** `--no-script`: without it `bun check` runs a package.json `check` script, which may be this gate. */
export default {
  id: "typecheck",
  description: "Type-check with bun check",
  command: "bun check --no-script",
  enabled: (root) => existsSync(join(root, "tsconfig.json")) || "no tsconfig.json",
  cores: "max",
} satisfies Stage;
