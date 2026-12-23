import type { FileSymbols } from "../graph/store.js";
import { isImplementationSource } from "../retrieval/source-kinds.js";

const SYMBOLS_PER_FILE = 25;
const HAIKU_BASE_PRICE_MAX_CHARS = 180_000;

export interface FileMap {
  text: string;
  files: FileSymbols[];
  truncated: boolean;
}

const renderFile = ({ path, symbols }: FileSymbols): string =>
  `${path}: ${symbols.slice(0, SYMBOLS_PER_FILE).map((s) => s.name).join(", ")}`;

export async function buildFileMap(
  indexed: FileSymbols[],
  likelyPaths: () => Promise<string[]>,
  maxChars: number = HAIKU_BASE_PRICE_MAX_CHARS
): Promise<FileMap> {
  const candidates = indexed.filter((f) => isImplementationSource(f.path));
  const complete = candidates.map(renderFile).join("\n");
  if (complete.length <= maxChars) return { text: complete, files: candidates, truncated: false };

  const likely = new Set(await likelyPaths());
  const likelyFirst = [...candidates.filter((f) => likely.has(f.path)), ...candidates.filter((f) => !likely.has(f.path))];
  const files: FileSymbols[] = [];
  const lines: string[] = [];
  let spent = 0;
  for (const file of likelyFirst) {
    const line = renderFile(file);
    if (spent + line.length + 1 > maxChars) break;
    spent += line.length + 1;
    files.push(file);
    lines.push(line);
  }
  return { text: lines.join("\n"), files, truncated: true };
}
