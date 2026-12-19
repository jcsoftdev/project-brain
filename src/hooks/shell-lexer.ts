export interface ShellWord {
  value: string;
  source: string;
  expands: boolean;
}

export type ShellToken = ShellWord | "end" | "open" | "close";

export interface ShellScript {
  tokens: ShellToken[];
  comments: string[];
}

interface HereDoc {
  delimiter: string;
  indented: boolean;
}

const BLANKS = /(?:[ \t\r]|\\\n)+/y;
const PROCESS_SUBSTITUTION = /[<>]\(/y;
const REDIRECTION = /(?:\d+|&)?(?:<<<|<<-?|<>|<&|<|>>|>&|>\||>)/y;
const HERE_DOC_OPERATOR = /^\d*<<-?$/;
const CONTROL_OPERATOR = /[;&|]/y;
const WORD_END = /[ \t\r\n;&|<>)]/y;
const PLAIN_TEXT = /[^ \t\r\n;&|<>()\\'"`$*?[{]+/y;
const PLAIN_QUOTED_TEXT = /[^"\\`$]+/y;
const ANSI_QUOTED = /\$'(?:\\[\s\S]|[^'\\])*'/y;
const BACKTICKS = /`(?:\\[\s\S]|[^`\\])*`/y;
const REST_OF_LINE = /[^\n]*/y;
const LINE_WITH_BREAK = /([^\n]*)(?:\n|$)/y;

class UnreadableShell extends Error {}

class ShellLexer {
  readonly comments: string[] = [];
  private at = 0;

  constructor(private readonly text: string) {}

  script(closing: ")" | null): ShellToken[] {
    const tokens: ShellToken[] = [];
    const hereDocs: HereDoc[] = [];
    let depth = 0;
    while (this.at < this.text.length) {
      if (this.take(BLANKS) !== null) continue;
      const char = this.text[this.at]!;
      if (char === "#") this.comments.push(this.take(REST_OF_LINE)!);
      else if (char === "\n") {
        this.at++;
        tokens.push("end");
        hereDocs.splice(0).forEach((hereDoc) => this.skipHereDoc(hereDoc));
      } else if (char === "(") {
        this.at++;
        depth++;
        tokens.push("open");
      } else if (char === ")") {
        this.at++;
        if (depth === 0 && closing === ")" && hereDocs.length === 0) return tokens;
        if (depth-- === 0) throw new UnreadableShell();
        tokens.push("close");
      } else if (this.take(PROCESS_SUBSTITUTION) !== null) {
        this.script(")");
        tokens.push({ value: "", source: "", expands: true });
      } else if (!this.skipRedirection(hereDocs)) tokens.push(this.take(CONTROL_OPERATOR) === null ? this.word() : "end");
    }
    if (closing !== null || depth > 0 || hereDocs.length > 0) throw new UnreadableShell();
    return tokens;
  }

  private take(pattern: RegExp): string | null {
    pattern.lastIndex = this.at;
    const match = pattern.exec(this.text);
    if (match === null) return null;
    this.at = pattern.lastIndex;
    return match[0];
  }

  private takeOrFail(pattern: RegExp): string {
    const taken = this.take(pattern);
    if (taken === null) throw new UnreadableShell();
    return taken;
  }

  private skipRedirection(hereDocs: HereDoc[]): boolean {
    const operator = this.take(REDIRECTION);
    if (operator === null) return false;
    this.take(BLANKS);
    const target = this.word();
    if (HERE_DOC_OPERATOR.test(operator)) hereDocs.push({ delimiter: target.value, indented: operator.endsWith("-") });
    return true;
  }

  private skipHereDoc({ delimiter, indented }: HereDoc): void {
    while (this.at < this.text.length) {
      const line = this.takeOrFail(LINE_WITH_BREAK).replace(/\n$/, "");
      if ((indented ? line.replace(/^\t+/, "") : line) === delimiter) return;
    }
    throw new UnreadableShell();
  }

  private word(): ShellWord {
    const start = this.at;
    const word: ShellWord = { value: "", source: "", expands: false };
    while (this.at < this.text.length && !this.isAt(WORD_END)) {
      const plain = this.take(PLAIN_TEXT);
      const char = this.text[this.at];
      if (plain !== null) word.value += plain;
      else if (char === "\\") this.escaped(word);
      else if (char === "'") this.singleQuoted(word);
      else if (char === '"') this.doubleQuoted(word);
      else if (char === "$" || char === "`") this.expansion(word, false);
      else if (char === "(") {
        this.at++;
        this.script(")");
        word.expands = true;
      } else {
        this.at++;
        word.value += char;
        word.expands = true;
      }
    }
    if (this.at === start) throw new UnreadableShell();
    word.source = this.text.slice(start, this.at);
    return word;
  }

  private isAt(pattern: RegExp): boolean {
    pattern.lastIndex = this.at;
    return pattern.test(this.text);
  }

  private escaped(word: ShellWord): void {
    const next = this.text[this.at + 1] ?? "";
    this.at += 2;
    if (next !== "\n") word.value += next;
  }

  private singleQuoted(word: ShellWord): void {
    const end = this.text.indexOf("'", this.at + 1);
    if (end === -1) throw new UnreadableShell();
    word.value += this.text.slice(this.at + 1, end);
    this.at = end + 1;
  }

  private doubleQuoted(word: ShellWord): void {
    this.at++;
    while (this.text[this.at] !== '"') {
      if (this.at >= this.text.length) throw new UnreadableShell();
      const plain = this.take(PLAIN_QUOTED_TEXT);
      if (plain !== null) word.value += plain;
      else if (this.text[this.at] === "\\") this.escaped(word);
      else this.expansion(word, true);
    }
    this.at++;
  }

  private expansion(word: ShellWord, isQuoted: boolean): void {
    word.expands = true;
    if (this.text[this.at] === "`") this.takeOrFail(BACKTICKS);
    else if (this.text.startsWith("$(", this.at)) {
      this.at += 2;
      this.script(")");
    } else if (this.text.startsWith("${", this.at)) this.skipBraces();
    else if (isQuoted || this.take(ANSI_QUOTED) === null) this.at++;
  }

  private skipBraces(): void {
    this.at++;
    let depth = 0;
    do {
      const char = this.text[this.at++];
      if (char === undefined) throw new UnreadableShell();
      if (char === "\\") this.at++;
      if (char === "{") depth++;
      if (char === "}") depth--;
    } while (depth > 0);
  }
}

export function readShell(text: string): ShellScript | null {
  const lexer = new ShellLexer(text);
  try {
    return { tokens: lexer.script(null), comments: lexer.comments };
  } catch {
    return null;
  }
}
