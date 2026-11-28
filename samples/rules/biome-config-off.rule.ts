import type { Rule } from "am-i-done";

/**
 * Turning a Biome rule off in biome.json is the quiet way past it: one line in a config file, for
 * every file, forever. An agent that cannot satisfy a rule edits the config instead of the code,
 * and the diff looks like housekeeping.
 *
 * This makes each loosening a decision. A rule set to `"off"` (as a string, or `{ "level": "off" }`)
 * must be one ALLOWED_OFF names, and the linter or a whole rule group cannot be switched off
 * (`"enabled": false`, `"recommended": false`). Adding to ALLOWED_OFF is then a change to this file,
 * which review sees for what it is. Overrides are checked the same way: off for some paths is still
 * off. It reads the file line by line, so a rule spread over lines in an unusual way can slip past;
 * Biome's own formatting of biome.json keeps it to one line.
 */
const ALLOWED_OFF: ReadonlySet<string> = new Set(["useLiteralKeys", "useBlockStatements"]);

const OFF = /"(\w+)"\s*:\s*(?:"off"|\{\s*"level"\s*:\s*"off")/g;
const DISABLED = /"(enabled|recommended)"\s*:\s*false/g;

export default {
  id: "biome-config-off",
  type: "check",
  category: "config",
  files: ["biome.json", "biome.jsonc", "**/biome.json", "**/biome.jsonc"],
  scold: "A Biome rule or the linter turned off in biome.json, outside the list of deliberate exceptions.",
  guidance: [
    "Fix the code the rule flags, and turn the rule back on.",
    "If it is wrong for some files, turn it off in an override for just those paths, and add it to ALLOWED_OFF in this rule with a comment saying why.",
    "If it is wrong for the whole project, add it to ALLOWED_OFF, with the reason, in the same change.",
  ],
  check(ctx) {
    ctx.file.content.split("\n").forEach((line, i) => {
      for (const m of line.matchAll(OFF)) {
        if (!ALLOWED_OFF.has(m[1] as string)) ctx.violated(i + 1, m.index + 1, line.trim());
      }
      for (const m of line.matchAll(DISABLED)) ctx.violated(i + 1, m.index + 1, line.trim());
    });
    return ctx.checked();
  },
} satisfies Rule;
