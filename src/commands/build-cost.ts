import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { clampCores } from "./build-cores.js";

export type JobsSetting = string | number;

export interface HeavyBuild {
  tool: "cargo" | "gradle" | "apple";
  arguments: string;
  inlineJobs: string | null;
  directory: string;
  backgroundBranch: number;
}

export interface JobsSources {
  environmentJobs: string | undefined;
  configuredJobs: (directory: string) => Promise<JobsSetting | null>;
}

const JOBS_FLAG = /\s(?:-j\s*=?\s*|--jobs(?:\s+|=))(\S+)/;
const NEXTEST = /\snextest(?=\s|$)/;
const NEXTEST_JOBS_FLAG = /\s--build-jobs(?:\s+|=)(\S+)/;
const FORWARDED_ARGUMENTS = /\s--(?:\s.*)?$/s;

export function jobsFlag(cargoArguments: string): string | null {
  const own = cargoArguments.replace(FORWARDED_ARGUMENTS, "");
  return (NEXTEST.test(own) ? NEXTEST_JOBS_FLAG : JOBS_FLAG).exec(own)?.[1] ?? null;
}

export function coresForJobs(jobs: JobsSetting | null, budget: number): number {
  const count = jobs === null || jobs === "" ? Number.NaN : Number(jobs);
  if (!Number.isInteger(count) || count === 0) return budget;
  return clampCores(count > 0 ? count : budget + count, budget);
}

export function jobsInConfig(text: string): JobsSetting | null {
  try {
    const { build } = Bun.TOML.parse(text) as { build?: { jobs?: unknown } };
    const jobs = build?.jobs;
    return typeof jobs === "number" || typeof jobs === "string" ? jobs : null;
  } catch {
    return null;
  }
}

function directoriesUpFrom(directory: string): string[] {
  const parent = dirname(directory);
  return parent === directory ? [directory] : [directory, ...directoriesUpFrom(parent)];
}

export async function configuredCargoJobs(
  directory: string,
  cargoHome: string = process.env.CARGO_HOME || join(homedir(), ".cargo"),
): Promise<JobsSetting | null> {
  const folders = [...directoriesUpFrom(directory).map((dir) => join(dir, ".cargo")), cargoHome];
  for (const file of folders.flatMap((folder) => [join(folder, "config"), join(folder, "config.toml")])) {
    const jobs = jobsInConfig(await readFile(file, "utf8").catch(() => ""));
    if (jobs !== null) return jobs;
  }
  return null;
}

async function coresForBuild(build: HeavyBuild, budget: number, sources: JobsSources): Promise<number> {
  if (build.tool !== "cargo") return budget;
  const jobs =
    jobsFlag(build.arguments) ??
    build.inlineJobs ??
    (sources.environmentJobs || null) ??
    (await sources.configuredJobs(build.directory));
  return coresForJobs(jobs, budget);
}

export async function buildCost(builds: HeavyBuild[], budget: number, sources: JobsSources): Promise<number> {
  const costOfBranch = new Map<number, number>();
  for (const build of builds) {
    const cost = await coresForBuild(build, budget, sources);
    costOfBranch.set(build.backgroundBranch, Math.max(cost, costOfBranch.get(build.backgroundBranch) ?? 0));
  }
  return clampCores([...costOfBranch.values()].reduce((sum, cost) => sum + cost, 0), budget);
}
