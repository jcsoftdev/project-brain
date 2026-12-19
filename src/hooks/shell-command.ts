import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { readShell, type ShellToken, type ShellWord } from "./shell-lexer.js";

export const COMMAND_START = String.raw`(?:^|[;&|({\n]|\$\()\s*`;
export const ENV_ASSIGNMENTS = String.raw`(?:env\s+)?(?:\w+=\S*\s+)*`;
export const WRAPPERS = String.raw`(?:(?:timeout|nice|time|command|exec|caffeinate)\s+(?:-\S+\s+)*(?:\d\S*\s+)?)*`;
const SEGMENT_END = /[;&|\n)]/;
const CHANGE_DIRECTORY = new RegExp(`${COMMAND_START}cd\\s+(?<target>[^\\s;&|)]+)`, "dg");
const SHELL_EXPANSION = /[$`*?]/;

const HERE_DOC = /<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2(?=\s|$)/g;
const SINGLE_QUOTED = /'[^']*'/g;
const DOUBLE_QUOTED = /"(?:\\.|[^"\\])*"/g;
const LINE_CONTINUATION = /\\\n/g;

const blank = (text: string): string => " ".repeat(text.length);
const maskQuoted = (text: string): string => `${text[0]}${"_".repeat(text.length - 2)}${text[0]}`;

export function withQuotedTextMasked(command: string): string {
  return command
    .replace(HERE_DOC, blank)
    .replace(SINGLE_QUOTED, maskQuoted)
    .replace(DOUBLE_QUOTED, maskQuoted)
    .replace(LINE_CONTINUATION, blank);
}

export function segmentAfter(command: string, from: number): string {
  const rest = command.slice(from);
  const end = rest.search(SEGMENT_END);
  return end === -1 ? rest : rest.slice(0, end);
}

function directoryChanges(command: string, code: string, position: number): string[] {
  return [...code.slice(0, position).matchAll(CHANGE_DIRECTORY)].map((change) => {
    const [from, to] = change.indices!.groups!.target!;
    return command.slice(from, to).replace(/^(["'])(.*)\1$/s, "$2").replace(/^~(?=\/|$)/, homedir());
  });
}

const needsShellExpansion = (text: string): boolean => SHELL_EXPANSION.test(text);

export function directoryAt(command: string, code: string, position: number, cwd: string): string {
  const literalTargets = directoryChanges(command, code, position).filter((target) => !needsShellExpansion(target));
  return resolve(cwd, ...literalTargets);
}

export interface ShellCommand {
  prefix: ShellWord[];
  words: ShellWord[];
  directory: string | null;
}

const ASSIGNMENT = /^\w+\+?=/;
const WRAPPER_PROGRAMS = new Set(["timeout", "nice", "time", "command", "exec", "caffeinate"]);
const CONTROL_KEYWORDS = new Set(["if", "then", "elif", "else", "while", "until", "do", "!"]);
const DIRECTORY_STACK_PROGRAMS = new Set(["pushd", "popd"]);
const LONGEST_PATH = 4_096;
const LOOKS_UP_PROGRAM = /^-\w*[vV]/;

function splitPrefix(words: ShellWord[]): Pick<ShellCommand, "prefix" | "words"> {
  let at = 0;
  for (; at < words.length; at++) {
    const { value, source } = words[at]!;
    if (ASSIGNMENT.test(source) || value === "env") continue;
    if (!WRAPPER_PROGRAMS.has(value)) break;
    if (value === "command" && LOOKS_UP_PROGRAM.test(words[at + 1]?.value ?? "")) return { prefix: words, words: [] };
    while (words[at + 1]?.value.startsWith("-")) at++;
    if (/^\d/.test(words[at + 1]?.value ?? "")) at++;
  }
  return { prefix: words.slice(0, at), words: words.slice(at) };
}

function directoryAfter([program, target, ...rest]: ShellWord[], directory: string | null): string | null {
  if (program === undefined) return directory;
  if (DIRECTORY_STACK_PROGRAMS.has(program.value)) return null;
  if (CONTROL_KEYWORDS.has(program.value)) return [target, ...rest].some((word) => word?.value === "cd") ? null : directory;
  if (program.value !== "cd") return directory;
  if (target === undefined) return homedir();
  if (target.expands || /^(?:-|~[^/])/.test(target.value)) return null;
  const path = target.value.replace(/^~(?=\/|$)/, homedir());
  if (directory === null && !isAbsolute(path)) return null;
  const destination = resolve(directory ?? "/", path);
  return destination.length > LONGEST_PATH ? null : destination;
}

const isCaseStatement = ([first, second]: ShellWord[]): boolean =>
  first?.source === "case" || (second?.source === "case" && CONTROL_KEYWORDS.has(first?.value ?? ""));

function commandsIn(tokens: ShellToken[], start: string): ShellCommand[] {
  const commands: ShellCommand[] = [];
  const outerDirectories: (string | null)[] = [];
  let directory: string | null = start;
  let words: ShellWord[] = [];
  let insideCondition = false;
  for (const token of [...tokens, "end" as const]) {
    if (typeof token !== "string") {
      if (token.source === "[[") insideCondition = true;
      if (token.source === "]]") insideCondition = false;
      if (words.length > 0 || token.source !== "{") words.push(token);
      continue;
    }
    if (insideCondition) continue;
    if (isCaseStatement(words)) return [];
    const command = splitPrefix(words);
    if (command.words.length > 0) commands.push({ ...command, directory });
    directory = directoryAfter(command.words, directory);
    words = [];
    if (token === "open") outerDirectories.push(directory);
    if (token === "close") directory = outerDirectories.pop() ?? null;
  }
  return commands;
}

export function shellCommands(command: string, cwd: string): ShellCommand[] {
  const script = readShell(command);
  return script === null ? [] : commandsIn(script.tokens, cwd);
}

export const shellComments = (command: string): string[] => readShell(command)?.comments ?? [];
