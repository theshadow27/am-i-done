import { expect, it } from "bun:test";
import { join } from "node:path";

import todoCitesIssue from "../templates/rules/todo-cites-issue.rule.js";
import { testRule } from "./engine/test-rule.js";

it("the rule init copies tells its two fixtures apart", async () => {
  const count = async (scenario: string) => {
    const path = join(import.meta.dir, `../templates/rules/fixtures/todo-cites-issue__${scenario}.ts.fixture`);
    return (await testRule(todoCitesIssue, { "src/a.ts": await Bun.file(path).text() })).length;
  };
  expect([await count("tracked"), await count("untracked")]).toEqual([0, 2]);
});
