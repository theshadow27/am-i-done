import { isRecord, record } from "./inspect.js";
import type { DoctorSnapshot } from "./types.js";

type Scripts = ReadonlyMap<string, string>;

/** Another CI system's configuration: the gate may well run there. */
const OTHER_CI =
  /^(?:\.gitlab-ci\.yml|azure-pipelines\.ya?ml|bitbucket-pipelines\.yml|Jenkinsfile|\.(?:circleci|buildkite)\/.*)$/;
const CHANGE = new Set(["push", "pull_request", "pull_request_target", "merge_group"]);
/** What a job and a step may set and still be understood. `defaults`, `shell` and the like are not here. */
const JOB = /^(?:name|runs-on|needs|if|strategy|permissions|concurrency|timeout-minutes|env|steps)$/;
const STEP = /^(?:name|id|if|env|with|uses|run|timeout-minutes|continue-on-error)$/;
const SETUP =
  /^(?:oven-sh\/setup-bun|actions\/(?:checkout|cache|setup-node|upload-artifact|download-artifact))@[\w./-]+$/;
/** A command in plain words: a built-in of a package manager, or a script by name. */
const COMMAND =
  /^(?:(?:bun|npm|pnpm|yarn) (install)|npm (ci)|bun (test|lint|fmt|check)|bun run (\w[\w:-]*))(?: [\w=./:@-]+)*$/;

/**
 * The workflows that run on a change, when every step of theirs is known not to run the gate;
 * otherwise empty. It recognises a short list and says nothing about the rest, because the ways to
 * reach the gate that doctor cannot see (a script, a task runner, an action) have no end.
 */
export function workflowsWithoutGate({ files, workflows, packageJson }: DoctorSnapshot): string[] {
  const unsure = workflows.some(({ text, data }) => text.includes("am-i-done") || !isRecord(data));
  if (unsure || files.some((file) => OTHER_CI.test(file))) return [];
  const scripts: Scripts = packageJson.state === "parsed" ? packageJson.data.scripts : new Map();
  const onChange = workflows.filter(({ data }) => runsOnChange(record(data)["on"]));
  return onChange.every(({ data }) => understood(record(data), scripts)) ? onChange.map(({ path }) => path) : [];
}

/** A push of tags alone is a release, not a check of a change. */
function runsOnChange(on: unknown): boolean {
  const events = isRecord(on) ? Object.keys(on) : [on].flat();
  const push = record(record(on)["push"]);
  const tagsOnly = "tags" in push && !("branches" in push);
  return events.some((event) => CHANGE.has(String(event)) && !(event === "push" && tagsOnly));
}

function understood(workflow: Record<string, unknown>, scripts: Scripts): boolean {
  if ("defaults" in workflow) return false;
  return Object.values(record(workflow["jobs"])).every((job) => {
    const { steps, ...rest } = record(job);
    if (!Array.isArray(steps) || !Object.keys(rest).every((key) => JOB.test(key))) return false;
    return steps.every((step) => {
      const { uses, run } = record(step);
      if (!Object.keys(record(step)).every((key) => STEP.test(key))) return false;
      return run === undefined ? SETUP.test(String(uses)) : harmless(String(run), scripts, new Set());
    });
  });
}

/** Whether every command in `text` is a {@link COMMAND}, through the package scripts it runs. */
function harmless(text: string, scripts: Scripts, seen: Set<string>): boolean {
  const commands = text.split(/\n|&&/).map((line) => line.trim());
  return commands.filter(Boolean).every((command) => {
    const [matched, install, ci, builtin, name] = COMMAND.exec(command) ?? [];
    if (matched === undefined || (name !== undefined && !scripts.has(name))) return false;
    // An install runs the lifecycle scripts, and `bun lint` runs a package.json script called lint.
    const runs = (install ?? ci) === undefined ? [builtin ?? name] : ["install", "prepare"];
    const hooked = runs.flatMap((script) => [`pre${script}`, `${script}`, `post${script}`]);
    return hooked.every((script) => {
      if (seen.has(script)) return true;
      seen.add(script);
      return harmless(scripts.get(script) ?? "", scripts, seen);
    });
  });
}
