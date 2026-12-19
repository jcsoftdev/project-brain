import { shellCommands } from "./shell-command.js";
import { jsWorkspace, packagesOf, scriptBody, type ProjectPackage, type ProjectProbe } from "./test-project.js";
import { PACKAGE_BINARY, wholeSuiteCandidates, type ScriptRun, type TestRun } from "./test-runners.js";

export interface ResolvedRun {
  run: TestRun;
  packages: ProjectPackage[] | null;
}

const MAX_SCRIPT_DEPTH = 4;
const APPENDED_TARGET = "appended-target";

const BINARY_LAUNCHER: Record<string, string> = { npm: "npx", pnpm: "pnpm exec", yarn: "yarn run", bun: "bunx" };

function narrowsByAppending(body: string, directory: string): boolean {
  const commands = shellCommands(`${body} ${APPENDED_TARGET}`, directory);
  const last = commands.at(-1);
  if (last === undefined || last.words.at(-2)?.value.startsWith("-") || wholeSuiteCandidates(commands).length !== 1) return false;
  const [run] = wholeSuiteCandidates([last]);
  return run !== undefined && run.runner !== "script" && run.paths.length === 1 && run.paths[0] === APPENDED_TARGET;
}

function joinedPrefix(outer: string, inner: string): string {
  if (outer === "" || inner === "") return outer + inner;
  return `${outer} ${/^\w+\+?=/.test(inner) ? "env " : ""}${inner}`;
}

const launchedDirectly = (inner: TestRun, { prefix, manager }: ScriptRun): TestRun => ({
  ...inner,
  prefix: joinedPrefix(prefix, inner.prefix),
  invocation: PACKAGE_BINARY.test(inner.invocation) ? `${BINARY_LAUNCHER[manager]} ${inner.invocation}` : inner.invocation,
});

const launchedByScript = (inner: TestRun, { prefix, invocation, manager, script, forwarded }: ScriptRun, directory: string): TestRun => ({
  ...inner,
  prefix,
  invocation,
  workingDirectory: directory,
  beforeTargets: ["run", script, ...(manager === "npm" ? ["--"] : [])],
  afterTargets: forwarded.map(({ source }) => source),
});

async function acrossMembers(outer: ScriptRun, script: string, root: string, probe: ProjectProbe): Promise<ResolvedRun[]> {
  const workspace = await jsWorkspace(outer.directory, root, outer.manager, script, probe);
  if (workspace === null) return [];
  const { prefix, invocation } = outer;
  const { directory, packages } = workspace;
  const run: TestRun = {
    runner: "workspace-script",
    kind: "js",
    prefix,
    invocation,
    workingDirectory: directory,
    directory,
    paths: [],
    beforeTargets: [],
    afterTargets: [],
    everyPackage: false,
    excludedPackages: [],
    tasks: [script],
  };
  return [{ run, packages }];
}

export async function resolveRuns(run: TestRun | ScriptRun, root: string, probe: ProjectProbe, depth = 0): Promise<ResolvedRun[]> {
  if (run.runner !== "script") return [{ run, packages: await packagesOf(run, root, probe) }];
  if (run.everyMember) return acrossMembers(run, run.script, root, probe);
  const body = depth < MAX_SCRIPT_DEPTH ? await scriptBody(run.directory, root, run.script, probe) : null;
  if (body === null) return [];

  const { directory, text } = body;
  const expanded = [text, ...run.forwarded.map(({ source }) => source)].join(" ");
  const inner = wholeSuiteCandidates(shellCommands(expanded, directory));
  const byScript = run.forwarded.every(({ value }) => value.startsWith("-")) && narrowsByAppending(text, directory);
  const resolved = inner.map(async (candidate): Promise<ResolvedRun[]> => {
    if (candidate.runner === "turbo") return acrossMembers(run, "test", root, probe);
    if (candidate.runner === "script") return resolveRuns(candidate, root, probe, depth + 1);
    const launched = byScript ? launchedByScript(candidate, run, directory) : launchedDirectly(candidate, run);
    return [{ run: launched, packages: await packagesOf(candidate, root, probe) }];
  });
  return (await Promise.all(resolved)).flat();
}
