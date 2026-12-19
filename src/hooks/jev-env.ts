/**
 * SessionStart hook: hand the stored TypeSafe token to the session's shell.
 *
 * Tools outside project-brain (the typesafe-ai skill, the TypeSafe SDK, ad-hoc
 * scripts) only read `TYPESAFE_API_KEY`, while the token `setup` stores lives in
 * `reranker.json`. Claude Code exposes `CLAUDE_ENV_FILE` to SessionStart hooks;
 * lines appended there are copied into the command line of every later Bash call, where
 * any process can read them with `ps`. So the line only names a private file to source,
 * and the token itself stays in that file.
 *
 * The line is appended, never written over, because other hooks share that file.
 * Nothing here may print: hook output lands in the transcript, and the token must
 * not.
 */

import { appendFile, readFile } from "node:fs/promises";
import { resolveRerankerToken, tokenExportPath, writeTokenExport } from "../rerank/token.js";

export interface JevEnvContext {
  env: Record<string, string | undefined>;
  readFile: (path: string) => Promise<string | null>;
  appendFile: (path: string, data: string) => Promise<void>;
  resolveToken: () => Promise<string | null>;
  exportPath: string;
  writeExport: (data: string) => Promise<void>;
}

/** POSIX single-quote escaping: a quote closes the string, is escaped, and reopens it. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Append the source line to `CLAUDE_ENV_FILE` when it is wanted. Returns whether it appended.
 *
 * An existing process value wins and is left alone: the user set it on purpose, and
 * the file may hold a different token than the one they are using right now.
 */
export async function exportJevEnv(ctx: JevEnvContext): Promise<boolean> {
  const envFile = ctx.env.CLAUDE_ENV_FILE;
  if (!envFile || ctx.env.TYPESAFE_API_KEY) return false;

  const token = await ctx.resolveToken();
  if (!token) return false;

  await ctx.writeExport(`export TYPESAFE_API_KEY=${shellQuote(token)}\n`);

  const current = (await ctx.readFile(envFile)) ?? "";
  const path = shellQuote(ctx.exportPath);
  const line = `if [ -r ${path} ]; then . ${path}; fi`;
  if (current.split("\n").some((l) => l.trim() === line)) return false;

  const separator = current === "" || current.endsWith("\n") ? "" : "\n";
  await ctx.appendFile(envFile, `${separator}${line}\n`);
  return true;
}

export async function execute(
  resolveToken: () => Promise<string | null> = () => resolveRerankerToken(),
  dataDir?: string
): Promise<void> {
  try {
    await exportJevEnv({
      env: process.env,
      readFile: (path) => readFile(path, "utf8").catch(() => null),
      // The mode applies only when this creates the file; Claude Code owns an existing one.
      appendFile: (path, data) => appendFile(path, data, { mode: 0o600 }),
      resolveToken,
      exportPath: tokenExportPath(dataDir),
      writeExport: (data) => writeTokenExport(data, dataDir),
    });
  } catch {
    // A failing hook would only add noise to a session start.
  }
}
