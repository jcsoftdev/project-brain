import { dlopen, FFIType } from "bun:ffi";

const PRIO_DARWIN_PROCESS = 4;
const PRIO_DARWIN_BG = 0x1000;
const PRIO_DARWIN_NORMAL = 0;

type SetPriority = (which: number, who: number, priority: number) => number;

export type BackgroundSwitch = (background: boolean) => void;

export const BACKGROUND_LAUNCHER: readonly string[] = process.platform === "darwin" ? ["/usr/sbin/taskpolicy", "-b"] : [];

function loadSetPriority(): SetPriority | null {
  try {
    const lib = dlopen("/usr/lib/libSystem.B.dylib", {
      setpriority: { args: [FFIType.i32, FFIType.u32, FFIType.i32], returns: FFIType.i32 },
    });
    return lib.symbols.setpriority as unknown as SetPriority;
  } catch {
    return null;
  }
}

function darwinProcessSwitch(): BackgroundSwitch {
  const setpriority = process.platform === "darwin" ? loadSetPriority() : null;
  if (!setpriority) return () => {};
  return (background) => {
    setpriority(PRIO_DARWIN_PROCESS, 0, background ? PRIO_DARWIN_BG : PRIO_DARWIN_NORMAL);
  };
}

export function backgroundScope(switchTo: BackgroundSwitch) {
  let holders = 0;
  return async function inBackground<T>(work: () => Promise<T>): Promise<T> {
    if (holders++ === 0) switchTo(true);
    try {
      return await work();
    } finally {
      if (--holders === 0) switchTo(false);
    }
  };
}

let processSwitch: BackgroundSwitch | undefined;

export const inBackground = backgroundScope((background) => (processSwitch ??= darwinProcessSwitch())(background));
