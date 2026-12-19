import type { ProcessRow } from "../hooks/session-versions.js";

export type BuildProcess = Pick<ProcessRow, "pid" | "ppid" | "comm">;

export interface TestPhaseSighting {
  runnerPid: number;
  polls: number;
}

const CARGO = /^cargo(?:-.+)?(?:\.exe)?$/;
const RUST_COMPILER = /^(?:rustc|rustdoc|clippy-driver|sccache|ccache)(?:\.exe)?$/;
const NATIVE_TOOLCHAIN = /^(?:.+-)?(?:cc|c\+\+|gcc|g\+\+|clang|clang\+\+|cc1|cc1plus|collect2|as|ar|ranlib|ld|ld64|lld|ld\.\w+|ld64\.lld|dsymutil)(?:-\d{1,2}(?:\.\d+)*)?(?:\.exe)?$/;
const NATIVE_BUILD_TOOL = /^(?:cmake|ninja|make|gmake|nasm)(?:\.exe)?$/;
const CARGO_BUILD_SCRIPT = /^build[-_]script[-_]/;
const OPAQUE_BUILDER = /^(?:gradle|java|xcodebuild|swift|swiftc|swift-(?:build|test|frontend|driver|package))$/;
const MAY_COMPILE = [RUST_COMPILER, NATIVE_TOOLCHAIN, NATIVE_BUILD_TOOL, CARGO_BUILD_SCRIPT, OPAQUE_BUILDER];

const TEST_BINARY_IN_DEPS = /\/deps\/[^/]+-[0-9a-f]{16}$/;
const TEST_BINARY_IN_BUILD_DIR = /\/build\/[^/]+\/([0-9a-f]{16})\/out\/[^/]+-\1$/;

const executableName = (comm: string): string => comm.split("/").pop() ?? comm;
const isCargo = (row: BuildProcess): boolean => CARGO.test(executableName(row.comm));
const mayCompile = (row: BuildProcess): boolean => MAY_COMPILE.some((tool) => tool.test(executableName(row.comm)));
const isTestBinary = (row: BuildProcess): boolean =>
  TEST_BINARY_IN_DEPS.test(row.comm) || TEST_BINARY_IN_BUILD_DIR.test(row.comm);

function processTree(rows: BuildProcess[], rootPid: number): BuildProcess[] {
  const tree = rows.filter((row) => row.pid === rootPid);
  for (const parent of tree) tree.push(...rows.filter((row) => row.ppid === parent.pid && row.pid !== parent.pid));
  return tree;
}

function lineage(tree: BuildProcess[], pid: number): Set<number> {
  const byPid = new Map(tree.map((row) => [row.pid, row]));
  const pids = new Set<number>();
  for (let row = byPid.get(pid); row && !pids.has(row.pid); row = byPid.get(row.ppid)) pids.add(row.pid);
  return pids;
}

function testRunnerPid(tree: BuildProcess[], previous: TestPhaseSighting | null): number | null {
  const cargos = tree.filter(isCargo);
  const running = cargos.find((cargo) => tree.some((row) => row.ppid === cargo.pid && isTestBinary(row)));
  const betweenTests = cargos.find((cargo) => cargo.pid === previous?.runnerPid);
  return (running ?? betweenTests)?.pid ?? null;
}

export function sightTestPhase(
  rows: BuildProcess[],
  shellPid: number,
  previous: TestPhaseSighting | null,
): TestPhaseSighting | null {
  const tree = processTree(rows, shellPid);
  if (tree.some(mayCompile)) return null;
  const runnerPid = testRunnerPid(tree, previous);
  if (runnerPid === null) return null;
  const runnerLineage = lineage(tree, runnerPid);
  if (tree.some((row) => isCargo(row) && !runnerLineage.has(row.pid))) return null;
  return { runnerPid, polls: previous?.runnerPid === runnerPid ? previous.polls + 1 : 1 };
}
