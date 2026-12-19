/** Shell and workflow command parsing for gate detection. */

const RUN_FLAGS_WITH_VALUE = new Set(["--cwd", "--config", "-c", "--elide-lines"]);

/** True when `command` runs the gate, not doctor, init, echo, or a similarly named binary. */
export function invokesGate(
  command: string,
  scripts: Record<string, string> | undefined,
  seen: Set<string> = new Set(),
): boolean {
  for (const segment of splitSegments(command)) {
    if (segmentInvokesGate(segment, scripts, seen)) return true;
  }
  return false;
}

export function hookCommands(path: string, text: string): string[] {
  if (/^lefthook\.ya?ml$/.test(path)) return yamlRunValues(text);
  return text
    .split("\n")
    .map((line) => stripHashComment(line).trim())
    .filter((line) => line !== "" && !line.startsWith("#!"));
}

export function workflowRuns(text: string): string[] {
  return yamlRunValues(text);
}

function segmentInvokesGate(segment: string, scripts: Record<string, string> | undefined, seen: Set<string>): boolean {
  const tokens = stripLaunchPrefix(shellTokens(segment));
  if (tokens.length === 0) return false;
  const head = tokens[0] ?? "";
  if (head === "echo" || head === "printf" || head === "cat") return false;
  if (isGateBinary(head)) return gateInvocation(tokens.slice(1), scripts, seen);
  if (head === "bunx" || (head === "bun" && tokens[1] === "x")) {
    const start = head === "bunx" ? 1 : 2;
    const at = skipFlags(tokens, start);
    return isGateBinary(tokens[at] ?? "") && gateArgs(tokens.slice(at + 1));
  }
  if (head !== "bun") return false;
  const afterBun = skipFlags(tokens, 1);
  if (tokens[afterBun] === "run") {
    const scriptAt = skipFlags(tokens, afterBun + 1);
    const name = tokens[scriptAt];
    if (name === undefined) return false;
    const args = tokens.slice(scriptAt + 1);
    if (name === "am-i-done") {
      if (!gateArgs(args)) return false;
      if (scripts?.["am-i-done"] === undefined) return true;
      return resolveScript(name, args, scripts, seen);
    }
    return resolveScript(name, args, scripts, seen);
  }
  const target = tokens[afterBun] ?? "";
  if (isGateEntry(target)) return gateArgs(tokens.slice(afterBun + 1));
  if (isGateBinary(target)) return gateInvocation(tokens.slice(afterBun + 1), scripts, seen);
  return false;
}

function gateInvocation(
  args: readonly string[],
  scripts: Record<string, string> | undefined,
  seen: Set<string>,
): boolean {
  if (!gateArgs(args)) return false;
  // Inside the am-i-done script itself, the binary is the gate; resolving again would recurse.
  if (seen.has("am-i-done")) return true;
  if (scripts !== undefined && Object.hasOwn(scripts, "am-i-done"))
    return resolveScript("am-i-done", args, scripts, seen);
  return true;
}

function resolveScript(
  name: string,
  args: readonly string[],
  scripts: Record<string, string> | undefined,
  seen: Set<string>,
): boolean {
  if (!gateArgs(args) || scripts === undefined || seen.has(name) || !Object.hasOwn(scripts, name)) return false;
  const body = scripts[name];
  if (typeof body !== "string") return false;
  seen.add(name);
  return invokesGate(body, scripts, seen);
}

function isGateBinary(token: string): boolean {
  return token === "am-i-done" || token.endsWith("/am-i-done") || token.endsWith("/am-i-done.exe");
}

function isGateEntry(token: string): boolean {
  return /(?:^|\/)am-i-done\.[cm]?ts$/.test(token);
}

/** doctor and init are not the gate; flags such as `--pre-commit` are. */
function gateArgs(args: readonly string[]): boolean {
  if (args.some((arg) => arg === "--help" || arg === "-h")) return false;
  const first = args.find((arg) => !arg.startsWith("-"));
  return first !== "doctor" && first !== "init";
}

function stripLaunchPrefix(tokens: string[]): string[] {
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i] ?? "")) i++;
  if (tokens[i] === "exec") i++;
  return tokens.slice(i);
}

function skipFlags(tokens: readonly string[], start: number): number {
  let i = start;
  while (i < tokens.length && (tokens[i] ?? "").startsWith("-")) {
    const flag = tokens[i] ?? "";
    i++;
    if (RUN_FLAGS_WITH_VALUE.has(flag) && tokens[i] !== undefined && !(tokens[i] ?? "").startsWith("-")) i++;
  }
  return i;
}

function splitSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] ?? "";
    if (quote !== undefined) {
      current += ch;
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "#" && (current === "" || /\s$/.test(current))) {
      while (i + 1 < command.length && command[i + 1] !== "\n") i++;
      continue;
    }
    if (ch === "\n" || ch === ";") {
      if (current.trim() !== "") segments.push(current.trim());
      current = "";
      continue;
    }
    if ((ch === "&" || ch === "|") && command[i + 1] === ch) {
      if (current.trim() !== "") segments.push(current.trim());
      current = "";
      i++;
      continue;
    }
    current += ch;
  }
  if (current.trim() !== "") segments.push(current.trim());
  return segments;
}

export function shellTokens(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;
  for (const ch of input) {
    if (quote !== undefined) {
      if (ch === quote) quote = undefined;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current !== "") {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current !== "") tokens.push(current);
  return tokens;
}

/** `run:` values from a workflow or lefthook file, including block scalars. */
export function yamlRunValues(text: string): string[] {
  const lines = text.split("\n");
  const runs: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const line = stripYamlComment(raw);
    const match = /^(\s*(?:-\s+)?)run:\s*(.*)$/.exec(line);
    if (match === null) continue;
    const value = (match[2] ?? "").trim();
    const indicator = /^([|>])([+-]?)(\d*)([+-]?)$/.exec(value);
    if (indicator === null) {
      if (value !== "") runs.push(unquote(value));
      continue;
    }
    const keyIndent = raw.search(/run:/);
    const explicit = indicator[3] === "" ? undefined : Number(indicator[3]);
    const block: string[] = [];
    let blockIndent = explicit === undefined ? undefined : keyIndent + explicit;
    for (i += 1; i < lines.length; i++) {
      const next = lines[i] ?? "";
      if (next.trim() === "") {
        block.push("");
        continue;
      }
      const nextIndent = next.search(/\S|$/);
      if (blockIndent === undefined) blockIndent = nextIndent;
      if (nextIndent < blockIndent || nextIndent <= keyIndent) {
        i -= 1;
        break;
      }
      block.push(next.slice(blockIndent));
    }
    const folded = indicator[1] === ">";
    runs.push(folded ? block.join(" ").trim() : block.join("\n").trim());
  }
  return runs;
}

function unquote(value: string): string {
  return value.replace(/^['"]|['"]$/g, "");
}

function stripHashComment(line: string): string {
  return line.replace(/#.*$/, "");
}

function stripYamlComment(line: string): string {
  return line.replace(/(?:^|\s)#.*$/, "");
}
