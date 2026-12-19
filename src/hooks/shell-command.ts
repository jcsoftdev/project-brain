import { homedir } from "node:os";
import { resolve } from "node:path";

export const COMMAND_START = String.raw`(?:^|[;&|({\n]|\$\()\s*`;
export const ENV_ASSIGNMENTS = String.raw`(?:env\s+)?(?:\w+=\S*\s+)*`;
export const WRAPPERS = String.raw`(?:(?:timeout|nice|time|command|exec|caffeinate)\s+(?:-\S+\s+)*(?:\d\S*\s+)?)*`;
const SEGMENT_END = /[;&|\n)]/;
const CHANGE_DIRECTORY = new RegExp(`${COMMAND_START}cd\\s+(?<target>[^\\s;&|)]+)`, "dg");
const SHELL_EXPANSION = /[$`*?]/;
const FILE_DESCRIPTOR_COPY = /\d*[<>]&(?:\d+|-)/g;
const REDIRECTION = /(?:&>>?|\d*(?:>>?|<(?!<)))\s*[^\s;&|()]*/g;
const COMMENT = /(?<=^|\s)#[^\n]*/gm;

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

export const needsShellExpansion = (text: string): boolean => SHELL_EXPANSION.test(text);

export function directoryAt(command: string, code: string, position: number, cwd: string): string {
  const literalTargets = directoryChanges(command, code, position).filter((target) => !needsShellExpansion(target));
  return resolve(cwd, ...literalTargets);
}

export interface ShellCommand {
  words: string[];
  directory: string | null;
}

const PROGRAM = new RegExp(`${COMMAND_START}${ENV_ASSIGNMENTS}${WRAPPERS}${ENV_ASSIGNMENTS}(?<program>[^\\s;&|()<>]+)`, "dg");

const unquoted = (word: string): string => word.replace(/(["'])(.*?)\1/gs, "$2");

export function shellCommands(command: string, cwd: string): ShellCommand[] {
  const code = withQuotedTextMasked(command).replace(COMMENT, blank).replace(FILE_DESCRIPTOR_COPY, blank).replace(REDIRECTION, blank);
  return [...code.matchAll(PROGRAM)].map((match) => {
    const [start, programEnd] = match.indices!.groups!.program!;
    const segment = code.slice(start, programEnd) + segmentAfter(code, programEnd);
    return {
      words: [...segment.matchAll(/\S+/g)].map((word) =>
        unquoted(command.slice(start + word.index, start + word.index + word[0].length)),
      ),
      directory: directoryChanges(command, code, match.index).some(needsShellExpansion)
        ? null
        : directoryAt(command, code, match.index, cwd),
    };
  });
}
