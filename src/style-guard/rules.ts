import { extname } from "node:path";

export type ShippedSkill = "brain-style" | "brain-unslop-ui";

export interface SkillRule {
  skill: ShippedSkill;
  appliesTo(filePath: string): boolean;
  summary: string;
}

export type PathVerdict = { kind: "apply"; skills: ShippedSkill[] } | { kind: "skip" } | { kind: "unknown" };

const extensionSet = (extensions: string[]): ReadonlySet<string> => new Set(extensions);

const CODE_EXTENSIONS = extensionSet([
  ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte", ".astro",
  ".py", ".go", ".rs", ".java", ".kt", ".kts", ".scala", ".swift", ".rb", ".php", ".cs",
  ".c", ".h", ".cc", ".cpp", ".hpp", ".dart", ".lua", ".ex", ".exs", ".sql", ".sh", ".bash", ".zsh",
]);

const INTERFACE_ENDINGS = [
  ".tsx", ".jsx", ".vue", ".svelte", ".astro", ".html", ".htm", ".css", ".scss", ".sass", ".less",
  ".blade.php", ".erb", ".hbs", ".ejs", ".njk", ".twig", ".liquid", ".heex", ".cshtml", ".razor", ".xaml", ".storyboard", ".xib",
];
const NATIVE_SCREEN = /(?:View|Screen|Page|Widget|Dialog|Sheet)\.(?:swift|kt)$|_(?:view|screen|page|widget|dialog|sheet)\.dart$/;
const TEST_FILE = /\.(?:test|spec)\.\w+$/;

const isCode = (filePath: string): boolean => CODE_EXTENSIONS.has(extname(filePath).toLowerCase());

const isInterface = (filePath: string): boolean => {
  const lower = filePath.toLowerCase();
  if (TEST_FILE.test(lower)) return false;
  return INTERFACE_ENDINGS.some((ending) => lower.endsWith(ending)) || NATIVE_SCREEN.test(filePath);
};

export const SKILL_RULES: readonly SkillRule[] = [
  {
    skill: "brain-style",
    summary: "how to write or edit source code: architecture first, typed contracts, no duplication, zero comments",
    appliesTo: isCode,
  },
  {
    skill: "brain-unslop-ui",
    summary: "how to build or restyle a user interface so it does not look AI-generated: screens, components, styles, templates",
    appliesTo: isInterface,
  },
];

export const NON_CODE_EXTENSIONS: ReadonlySet<string> = extensionSet([
  ".md", ".mdx", ".txt", ".json", ".jsonc", ".yaml", ".yml", ".toml", ".lock", ".csv", ".log",
  ".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".pdf", ".ini", ".map",
]);

export function classifyPath(filePath: string): PathVerdict {
  const extension = extname(filePath).toLowerCase();
  const skills = SKILL_RULES.filter((rule) => rule.appliesTo(filePath)).map((rule) => rule.skill);
  if (skills.length > 0) return { kind: "apply", skills };
  return NON_CODE_EXTENSIONS.has(extension) ? { kind: "skip" } : { kind: "unknown" };
}
