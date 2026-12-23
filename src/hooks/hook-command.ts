const PROGRAM = "project-brain";
const INSTALL_DIRS = ["/opt/homebrew/bin", "/usr/local/bin", "/home/linuxbrew/.linuxbrew/bin", "$HOME/.local/bin", "$HOME/.bun/bin"];
const IGNORE_FAILURE = " 2>/dev/null || true";

const MISSING_NOTICE = JSON.stringify({
  systemMessage: "project-brain is not installed on this machine, so its hooks and guards are off. Install: https://github.com/jcsoftdev/project-brain#install",
});

export interface HookCommandOptions {
  ignoreFailure?: boolean;
  noticeWhenMissing?: boolean;
  platform?: NodeJS.Platform;
}

export function hookCommand(command: string, options: HookCommandOptions = {}): string {
  const run = options.ignoreFailure ? `${command}${IGNORE_FAILURE}` : command;
  if ((options.platform ?? process.platform) === "win32") return run;

  const whenMissing = options.noticeWhenMissing ? `{ echo '${MISSING_NOTICE}'; exit 0; }` : "exit 0";
  return [
    `PATH="$PATH:${INSTALL_DIRS.join(":")}"`,
    `command -v ${PROGRAM} >/dev/null || ${whenMissing}`,
    options.ignoreFailure ? run : `exec ${run}`,
  ].join("; ");
}

export function isBareForm(installed: string, command: string, options: HookCommandOptions = {}): boolean {
  return installed === command || (options.ignoreFailure === true && installed === `${command}${IGNORE_FAILURE}`);
}
