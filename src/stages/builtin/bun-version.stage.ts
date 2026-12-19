import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { Stage } from "../../types.js";

/** `package.json`'s `packageManager` when it names Bun, else `undefined`. */
export function bunPin(root: string): string | undefined {
  try {
    const { packageManager } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      packageManager?: unknown;
    };
    return typeof packageManager === "string" && packageManager.startsWith("bun@")
      ? packageManager.slice(4)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Run first, because a different Bun fails later stages under other names. A pin that is not an
 * exact version cannot be compared, so it fails rather than passes.
 */
export default {
  id: "bun-version",
  description: "The running Bun is the one package.json pins",
  phase: "setup",
  enabled: (root) => bunPin(root) !== undefined || 'package.json pins no "packageManager": "bun@<version>"',
  command: async ({ root }) => {
    // Corepack appends a hash (`bun@1.4.5+sha512.…`); the version is what precedes it.
    const pin = (bunPin(root) ?? "").split("+")[0] as string;
    if (!/^\d+\.\d+\.\d+$/.test(pin))
      return { success: false, error: `packageManager "bun@${pin}" is not an exact version` };
    if (pin === Bun.version) return true;
    return { success: false, error: `Bun ${Bun.version} is running, but package.json pins bun@${pin}` };
  },
  onFailure: 'Install the pinned Bun: curl -fsSL https://bun.sh/install | bash -s "bun-v<version>"',
} satisfies Stage;
