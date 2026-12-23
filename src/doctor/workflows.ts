import { isRecord, record } from "./inspect.js";
import type { DoctorSnapshot, Workflow } from "./types.js";

/** The gate, but not the commands beside it, which check nothing. */
const GATE = /am-i-done(?!\S*\s+(?:doctor|init)\b)/;
/** Tools that run commands defined somewhere doctor does not read. */
const RUNS_ELSEWHERE = /(?:^|[\s;&|(])(?:make|just|task|docker|docker-compose|podman|earthly|dagger|nix)(?=\s|$)/;
const SCRIPT_FILE = /\.(?:sh|bash|zsh|py|rb|pl|[cm]?[jt]s|[jt]sx)$/;
/** Another CI system's configuration, or a gate of a package's own: the gate may well run there. */
const ELSEWHERE =
  /^(?:\.gitlab-ci\.yml|azure-pipelines\.ya?ml|bitbucket-pipelines\.yml|Jenkinsfile|\.(?:circleci|buildkite)\/.*|.+\/done\.toml)$/;

/**
 * The workflows that run commands on a change, when it is certain that none of them runs the gate;
 * otherwise empty. A command doctor cannot follow (a script file, a Makefile, a local action, a
 * reusable workflow) may run it, so any one of those is enough to say nothing.
 */
export function workflowsWithoutGate(snapshot: DoctorSnapshot): string[] {
  const scripts = snapshot.packageJson.state === "parsed" ? snapshot.packageJson.data.scripts : new Map();
  if (snapshot.files.some((file) => ELSEWHERE.test(file))) return [];
  if (snapshot.workflows.some((workflow) => mayRunGate(workflow, scripts))) return [];
  return snapshot.workflows
    .filter((workflow) => runsOnChange(record(workflow.data)["on"]) && commands(workflow).length > 0)
    .map((workflow) => workflow.path);
}

function jobs(workflow: Workflow): Record<string, unknown>[] {
  return Object.values(record(record(workflow.data)["jobs"])).filter(isRecord);
}

function steps(workflow: Workflow): Record<string, unknown>[] {
  return jobs(workflow).flatMap((job) => (Array.isArray(job["steps"]) ? job["steps"].filter(isRecord) : []));
}

function commands(workflow: Workflow): string[] {
  return steps(workflow).flatMap((step) => (typeof step["run"] === "string" ? [step["run"]] : []));
}

/** Pull requests, or pushes to a branch. A push of tags alone is a release, not a check of a change. */
function runsOnChange(on: unknown): boolean {
  const events = isRecord(on) ? Object.keys(on) : [on].flat();
  if (events.some((event) => event === "pull_request" || event === "merge_group")) return true;
  const push = record(record(on)["push"]);
  return events.includes("push") && !("tags" in push && !("branches" in push));
}

function mayRunGate(workflow: Workflow, scripts: ReadonlyMap<string, string>): boolean {
  // Every value, not only `run`: a matrix, an env or an action's input can hold the command.
  if (values(jobs(workflow)).some((value) => GATE.test(value))) return true;
  if (jobs(workflow).some((job) => "uses" in job)) return true;
  if (steps(workflow).some((step) => String(step["uses"]).startsWith("./"))) return true;
  return commands(workflow).some((command) => leadsToGate(command, scripts, new Set()));
}

/** Every string in `value`, except the names that only label a job or a step. */
function values(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(values);
  return Object.entries(record(value)).flatMap(([key, entry]) => (key === "name" ? [] : values(entry)));
}

function leadsToGate(command: string, scripts: ReadonlyMap<string, string>, seen: Set<string>): boolean {
  if (GATE.test(command) || RUNS_ELSEWHERE.test(command)) return true;
  return command.split(/[\s;&|()"'`]+/).some((word) => {
    if (word.startsWith("./") || SCRIPT_FILE.test(word)) return true;
    // GATE has already judged this one, arguments included: `am-i-done doctor` is not a run of the gate.
    const script = word === "am-i-done" ? undefined : scripts.get(word);
    if (script === undefined || seen.has(word)) return false;
    seen.add(word);
    return leadsToGate(script, scripts, seen);
  });
}
