import type { Rule } from "am-i-done";

/**
 * The changelog is written from memory once a release is out, or not at all. So the version in
 * package.json needs a heading of its own (`## 1.2.3 - 2026-01-31`) before the gate passes, and the
 * publish workflow runs the gate. Changes since that version sit under `## Unreleased`, which this
 * does not ask for.
 */
export default {
  id: "version-in-changelog",
  type: "check",
  category: "config",
  files: ["package.json", "CHANGELOG.md"],
  scold: "CHANGELOG.md says nothing about the version in package.json.",
  guidance: [
    "Give the version a heading, `## <version> - <yyyy-mm-dd>`, over what users will notice in it.",
    "If those changes sit under `## Unreleased`, rename that heading, and add a new empty one above it.",
  ],
  check(ctx) {
    if (ctx.file.relativePath !== "package.json") return ctx.skipped();
    const { content } = ctx.file;
    const { version } = JSON.parse(content) as { version?: unknown };
    const changelog = ctx.files.get("CHANGELOG.md")?.content ?? "";
    const released = changelog.split(/\r?\n/).flatMap((line) => /^## (\S+) - \d{4}-\d{2}-\d{2}$/.exec(line)?.[1] ?? []);
    if (!released.some((heading) => heading === version)) {
      const line = content.split("\n").findIndex((text) => text.includes('"version"'));
      ctx.violated(Math.max(line, 0) + 1, 1, `"version": ${JSON.stringify(version)}`);
    }
    return ctx.checked();
  },
} satisfies Rule;
