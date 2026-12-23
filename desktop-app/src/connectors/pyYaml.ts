import { PyBytes, PyDate, PyValue } from './py';

/**
 * `yaml.safe_load` as PyYAML 6 does it (the pure-Python SafeLoader the cloud's spec reader
 * uses): YAML 1.1 scalars (`yes` is true, `0777` is octal, `2020-01-01` a date), anchors,
 * aliases and merge keys, and the same refusals (a tab before a value, two documents, an
 * unknown tag). The scanner is a line-for-line port of PyYAML's, because that is where the
 * rules that decide what a document means live; the parser and composer are folded into one
 * recursive descent over its tokens.
 */

export class YamlError extends Error {}

const BREAK = '\r\n\x85\u{2028}\u{2029}';
const NUL_BREAK = `\0${BREAK}`;
const BLANK_END = `\0 \t${BREAK}`;
const NON_PRINTABLE = /[^\t\n\r\x20-\x7E\x85\xA0-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]/u;

const has = (set: string, ch: string) => ch.length > 0 && set.includes(ch);
const isWordChar = (ch: string) => (ch >= '0' && ch <= '9') || (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '-' || ch === '_';
const isHex = (ch: string) => ch.length === 1 && /[0-9A-Fa-f]/.test(ch);

type TokenType =
  | 'StreamStart' | 'StreamEnd' | 'Directive' | 'DocumentStart' | 'DocumentEnd'
  | 'BlockSequenceStart' | 'BlockMappingStart' | 'BlockEnd'
  | 'FlowSequenceStart' | 'FlowMappingStart' | 'FlowSequenceEnd' | 'FlowMappingEnd'
  | 'Key' | 'Value' | 'BlockEntry' | 'FlowEntry' | 'Alias' | 'Anchor' | 'Tag' | 'Scalar';

interface Token {
  type: TokenType;
  value?: string;
  plain?: boolean;
  tag?: [string | null, string];
  directive?: { name: string; handle?: string; prefix?: string; version?: [number, number] };
}

interface SimpleKey {
  tokenNumber: number;
  required: boolean;
  index: number;
  line: number;
  column: number;
}

class Scanner {
  private readonly chars: string[];
  private pointer = 0;
  private index = 0;
  private line = 0;
  private column = 0;

  private done = false;
  private flowLevel = 0;
  private readonly tokens: Token[] = [];
  private tokensTaken = 0;
  private indent = -1;
  private readonly indents: number[] = [];
  private allowSimpleKey = true;
  private possibleSimpleKeys = new Map<number, SimpleKey>();

  constructor(text: string) {
    if (NON_PRINTABLE.test(text)) throw new YamlError('special characters are not allowed');
    this.chars = Array.from(text);
    this.tokens.push({ type: 'StreamStart' });
  }

  // Reader.

  private peek(i = 0): string {
    return this.chars[this.pointer + i] ?? '\0';
  }

  private prefix(length = 1): string {
    return this.chars.slice(this.pointer, this.pointer + length).join('');
  }

  private forward(length = 1): void {
    while (length--) {
      const ch = this.chars[this.pointer++] ?? '\0';
      this.index++;
      if (has('\n\x85\u{2028}\u{2029}', ch) || (ch === '\r' && this.peek() !== '\n')) {
        this.line++;
        this.column = 0;
      } else if (ch !== '\u{FEFF}') this.column++;
    }
  }

  // Public.

  check(...types: TokenType[]): boolean {
    while (this.needMoreTokens()) this.fetchMoreTokens();
    return this.tokens.length > 0 && (types.length === 0 || types.includes(this.tokens[0].type));
  }

  peekToken(): Token | null {
    while (this.needMoreTokens()) this.fetchMoreTokens();
    return this.tokens[0] ?? null;
  }

  getToken(): Token {
    while (this.needMoreTokens()) this.fetchMoreTokens();
    this.tokensTaken++;
    return this.tokens.shift()!;
  }

  // Private.

  private needMoreTokens(): boolean {
    if (this.done) return false;
    if (this.tokens.length === 0) return true;
    this.stalePossibleSimpleKeys();
    return this.nextPossibleSimpleKey() === this.tokensTaken;
  }

  private fetchMoreTokens(): void {
    this.scanToNextToken();
    this.stalePossibleSimpleKeys();
    this.unwindIndent(this.column);
    const ch = this.peek();
    if (ch === '\0') return this.fetchStreamEnd();
    if (ch === '%' && this.column === 0) return this.fetchDirective();
    if (ch === '-' && this.checkDocumentIndicator('---')) return this.fetchDocumentIndicator('DocumentStart');
    if (ch === '.' && this.checkDocumentIndicator('...')) return this.fetchDocumentIndicator('DocumentEnd');
    if (ch === '[') return this.fetchFlowCollectionStart('FlowSequenceStart');
    if (ch === '{') return this.fetchFlowCollectionStart('FlowMappingStart');
    if (ch === ']') return this.fetchFlowCollectionEnd('FlowSequenceEnd');
    if (ch === '}') return this.fetchFlowCollectionEnd('FlowMappingEnd');
    if (ch === ',') return this.fetchFlowEntry();
    if (ch === '-' && has(BLANK_END, this.peek(1))) return this.fetchBlockEntry();
    if (ch === '?' && (this.flowLevel > 0 || has(BLANK_END, this.peek(1)))) return this.fetchKey();
    if (ch === ':' && (this.flowLevel > 0 || has(BLANK_END, this.peek(1)))) return this.fetchValue();
    if (ch === '*') return this.fetchAnchor('Alias');
    if (ch === '&') return this.fetchAnchor('Anchor');
    if (ch === '!') return this.fetchTag();
    if (ch === '|' && this.flowLevel === 0) return this.fetchBlockScalar(false);
    if (ch === '>' && this.flowLevel === 0) return this.fetchBlockScalar(true);
    if (ch === "'") return this.fetchFlowScalar(false);
    if (ch === '"') return this.fetchFlowScalar(true);
    if (this.checkPlain()) return this.fetchPlain();
    throw new YamlError(`found character ${JSON.stringify(ch)} that cannot start any token`);
  }

  // Simple keys.

  private nextPossibleSimpleKey(): number | null {
    let min: number | null = null;
    for (const key of this.possibleSimpleKeys.values()) if (min === null || key.tokenNumber < min) min = key.tokenNumber;
    return min;
  }

  private stalePossibleSimpleKeys(): void {
    for (const [level, key] of [...this.possibleSimpleKeys]) {
      if (key.line !== this.line || this.index - key.index > 1024) {
        if (key.required) throw new YamlError("while scanning a simple key: could not find expected ':'");
        this.possibleSimpleKeys.delete(level);
      }
    }
  }

  private savePossibleSimpleKey(): void {
    const required = this.flowLevel === 0 && this.indent === this.column;
    if (this.allowSimpleKey) {
      this.removePossibleSimpleKey();
      this.possibleSimpleKeys.set(this.flowLevel, {
        tokenNumber: this.tokensTaken + this.tokens.length,
        required,
        index: this.index,
        line: this.line,
        column: this.column,
      });
    }
  }

  private removePossibleSimpleKey(): void {
    const key = this.possibleSimpleKeys.get(this.flowLevel);
    if (key) {
      if (key.required) throw new YamlError("while scanning a simple key: could not find expected ':'");
      this.possibleSimpleKeys.delete(this.flowLevel);
    }
  }

  // Indentation.

  private unwindIndent(column: number): void {
    if (this.flowLevel) return;
    while (this.indent > column) {
      this.indent = this.indents.pop()!;
      this.tokens.push({ type: 'BlockEnd' });
    }
  }

  private addIndent(column: number): boolean {
    if (this.indent < column) {
      this.indents.push(this.indent);
      this.indent = column;
      return true;
    }
    return false;
  }

  // Fetchers.

  private fetchStreamEnd(): void {
    this.unwindIndent(-1);
    this.removePossibleSimpleKey();
    this.allowSimpleKey = false;
    this.possibleSimpleKeys = new Map();
    this.tokens.push({ type: 'StreamEnd' });
    this.done = true;
  }

  private fetchDirective(): void {
    this.unwindIndent(-1);
    this.removePossibleSimpleKey();
    this.allowSimpleKey = false;
    this.tokens.push(this.scanDirective());
  }

  private checkDocumentIndicator(marker: string): boolean {
    return this.column === 0 && this.prefix(3) === marker && has(BLANK_END, this.peek(3));
  }

  private fetchDocumentIndicator(type: 'DocumentStart' | 'DocumentEnd'): void {
    this.unwindIndent(-1);
    this.removePossibleSimpleKey();
    this.allowSimpleKey = false;
    this.forward(3);
    this.tokens.push({ type });
  }

  private fetchFlowCollectionStart(type: 'FlowSequenceStart' | 'FlowMappingStart'): void {
    this.savePossibleSimpleKey();
    this.flowLevel++;
    this.allowSimpleKey = true;
    this.forward();
    this.tokens.push({ type });
  }

  private fetchFlowCollectionEnd(type: 'FlowSequenceEnd' | 'FlowMappingEnd'): void {
    this.removePossibleSimpleKey();
    this.flowLevel--;
    this.allowSimpleKey = false;
    this.forward();
    this.tokens.push({ type });
  }

  private fetchFlowEntry(): void {
    this.allowSimpleKey = true;
    this.removePossibleSimpleKey();
    this.forward();
    this.tokens.push({ type: 'FlowEntry' });
  }

  private fetchBlockEntry(): void {
    if (!this.flowLevel) {
      if (!this.allowSimpleKey) throw new YamlError('sequence entries are not allowed here');
      if (this.addIndent(this.column)) this.tokens.push({ type: 'BlockSequenceStart' });
    }
    this.allowSimpleKey = true;
    this.removePossibleSimpleKey();
    this.forward();
    this.tokens.push({ type: 'BlockEntry' });
  }

  private fetchKey(): void {
    if (!this.flowLevel) {
      if (!this.allowSimpleKey) throw new YamlError('mapping keys are not allowed here');
      if (this.addIndent(this.column)) this.tokens.push({ type: 'BlockMappingStart' });
    }
    this.allowSimpleKey = !this.flowLevel;
    this.removePossibleSimpleKey();
    this.forward();
    this.tokens.push({ type: 'Key' });
  }

  private fetchValue(): void {
    const key = this.possibleSimpleKeys.get(this.flowLevel);
    if (key) {
      this.possibleSimpleKeys.delete(this.flowLevel);
      this.tokens.splice(key.tokenNumber - this.tokensTaken, 0, { type: 'Key' });
      if (!this.flowLevel && this.addIndent(key.column)) this.tokens.splice(key.tokenNumber - this.tokensTaken, 0, { type: 'BlockMappingStart' });
      this.allowSimpleKey = false;
    } else {
      if (!this.flowLevel) {
        if (!this.allowSimpleKey) throw new YamlError('mapping values are not allowed here');
        if (this.addIndent(this.column)) this.tokens.push({ type: 'BlockMappingStart' });
      }
      this.allowSimpleKey = !this.flowLevel;
      this.removePossibleSimpleKey();
    }
    this.forward();
    this.tokens.push({ type: 'Value' });
  }

  private fetchAnchor(type: 'Alias' | 'Anchor'): void {
    this.savePossibleSimpleKey();
    this.allowSimpleKey = false;
    this.forward();
    let length = 0;
    while (isWordChar(this.peek(length))) length++;
    if (!length) throw new YamlError(`while scanning an ${type.toLowerCase()}: expected alphabetic or numeric character`);
    const value = this.prefix(length);
    this.forward(length);
    if (!has(`\0 \t${BREAK}?:,]}%@\``, this.peek())) throw new YamlError(`while scanning an ${type.toLowerCase()}: expected alphabetic or numeric character`);
    this.tokens.push({ type, value });
  }

  private fetchTag(): void {
    this.savePossibleSimpleKey();
    this.allowSimpleKey = false;
    this.tokens.push(this.scanTag());
  }

  private fetchBlockScalar(folded: boolean): void {
    this.allowSimpleKey = true;
    this.removePossibleSimpleKey();
    this.tokens.push(this.scanBlockScalar(folded));
  }

  private fetchFlowScalar(double: boolean): void {
    this.savePossibleSimpleKey();
    this.allowSimpleKey = false;
    this.tokens.push(this.scanFlowScalar(double));
  }

  private fetchPlain(): void {
    this.savePossibleSimpleKey();
    this.allowSimpleKey = false;
    this.tokens.push(this.scanPlain());
  }

  private checkPlain(): boolean {
    const ch = this.peek();
    return !has(`\0 \t${BREAK}-?:,[]{}#&*!|>'"%@\``, ch)
      || (!has(BLANK_END, this.peek(1)) && (ch === '-' || (!this.flowLevel && (ch === '?' || ch === ':'))));
  }

  // Scanners.

  private scanToNextToken(): void {
    if (this.index === 0 && this.peek() === '\u{FEFF}') this.forward();
    for (;;) {
      while (this.peek() === ' ') this.forward();
      if (this.peek() === '#') while (!has(NUL_BREAK, this.peek())) this.forward();
      if (this.scanLineBreak()) {
        if (!this.flowLevel) this.allowSimpleKey = true;
      } else return;
    }
  }

  private scanDirective(): Token {
    this.forward();
    let length = 0;
    while (isWordChar(this.peek(length))) length++;
    if (!length) throw new YamlError('while scanning a directive: expected alphabetic or numeric character');
    const name = this.prefix(length);
    this.forward(length);
    if (!has(`\0 ${BREAK}`, this.peek())) throw new YamlError('while scanning a directive: expected alphabetic or numeric character');
    const token: Token = { type: 'Directive', directive: { name } };
    if (name === 'YAML') {
      while (this.peek() === ' ') this.forward();
      const major = this.scanDirectiveNumber();
      if (this.peek() !== '.') throw new YamlError("while scanning a directive: expected a digit or '.'");
      this.forward();
      const minor = this.scanDirectiveNumber();
      if (!has(`\0 ${BREAK}`, this.peek())) throw new YamlError("while scanning a directive: expected a digit or ' '");
      token.directive!.version = [major, minor];
    } else if (name === 'TAG') {
      while (this.peek() === ' ') this.forward();
      const handle = this.scanTagHandle();
      if (this.peek() !== ' ') throw new YamlError("while scanning a directive: expected ' '");
      while (this.peek() === ' ') this.forward();
      const prefix = this.scanTagUri();
      if (!has(`\0 ${BREAK}`, this.peek())) throw new YamlError("while scanning a directive: expected ' '");
      token.directive!.handle = handle;
      token.directive!.prefix = prefix;
    } else {
      while (!has(NUL_BREAK, this.peek())) this.forward();
    }
    while (this.peek() === ' ') this.forward();
    if (this.peek() === '#') while (!has(NUL_BREAK, this.peek())) this.forward();
    if (!has(NUL_BREAK, this.peek())) throw new YamlError('while scanning a directive: expected a comment or a line break');
    this.scanLineBreak();
    return token;
  }

  private scanDirectiveNumber(): number {
    if (!(this.peek() >= '0' && this.peek() <= '9' && this.peek().length === 1)) throw new YamlError('while scanning a directive: expected a digit');
    let length = 0;
    while (this.peek(length) >= '0' && this.peek(length) <= '9' && this.peek(length).length === 1) length++;
    const value = Number(this.prefix(length));
    this.forward(length);
    return value;
  }

  private scanTag(): Token {
    let ch = this.peek(1);
    let handle: string | null;
    let suffix: string;
    if (ch === '<') {
      handle = null;
      this.forward(2);
      suffix = this.scanTagUri();
      if (this.peek() !== '>') throw new YamlError("while parsing a tag: expected '>'");
      this.forward();
    } else if (has(BLANK_END, ch)) {
      handle = null;
      suffix = '!';
      this.forward();
    } else {
      let length = 1;
      let useHandle = false;
      while (!has(`\0 ${BREAK}`, ch)) {
        if (ch === '!') {
          useHandle = true;
          break;
        }
        length++;
        ch = this.peek(length);
      }
      if (useHandle) handle = this.scanTagHandle();
      else {
        handle = '!';
        this.forward();
      }
      suffix = this.scanTagUri();
    }
    if (!has(`\0 ${BREAK}`, this.peek())) throw new YamlError("while scanning a tag: expected ' '");
    return { type: 'Tag', tag: [handle, suffix] };
  }

  private scanBlockScalar(folded: boolean): Token {
    const chunks: string[] = [];
    this.forward();
    let chomping: boolean | null = null;
    let increment: number | null = null;
    let ch = this.peek();
    const digit = (c: string) => c.length === 1 && c >= '0' && c <= '9';
    if (ch === '+' || ch === '-') {
      chomping = ch === '+';
      this.forward();
      ch = this.peek();
      if (digit(ch)) {
        increment = Number(ch);
        if (increment === 0) throw new YamlError('while scanning a block scalar: expected indentation indicator in the range 1-9, but found 0');
        this.forward();
      }
    } else if (digit(ch)) {
      increment = Number(ch);
      if (increment === 0) throw new YamlError('while scanning a block scalar: expected indentation indicator in the range 1-9, but found 0');
      this.forward();
      ch = this.peek();
      if (ch === '+' || ch === '-') {
        chomping = ch === '+';
        this.forward();
      }
    }
    if (!has(`\0 ${BREAK}`, this.peek())) throw new YamlError('while scanning a block scalar: expected chomping or indentation indicators');
    while (this.peek() === ' ') this.forward();
    if (this.peek() === '#') while (!has(NUL_BREAK, this.peek())) this.forward();
    if (!has(NUL_BREAK, this.peek())) throw new YamlError('while scanning a block scalar: expected a comment or a line break');
    this.scanLineBreak();

    const minIndent = Math.max(this.indent + 1, 1);
    let breaks: string[];
    let indent: number;
    if (increment === null) {
      const found = this.scanBlockScalarIndentation();
      breaks = found.breaks;
      indent = Math.max(minIndent, found.maxIndent);
    } else {
      indent = minIndent + increment - 1;
      breaks = this.scanBlockScalarBreaks(indent);
    }
    let lineBreak = '';
    while (this.column === indent && this.peek() !== '\0') {
      chunks.push(...breaks);
      const leadingNonSpace = !has(' \t', this.peek());
      let length = 0;
      while (!has(NUL_BREAK, this.peek(length))) length++;
      chunks.push(this.prefix(length));
      this.forward(length);
      lineBreak = this.scanLineBreak();
      breaks = this.scanBlockScalarBreaks(indent);
      if (this.column === indent && this.peek() !== '\0') {
        if (folded && lineBreak === '\n' && leadingNonSpace && !has(' \t', this.peek())) {
          if (!breaks.length) chunks.push(' ');
        } else chunks.push(lineBreak);
      } else break;
    }
    if (chomping !== false) chunks.push(lineBreak);
    if (chomping === true) chunks.push(...breaks);
    return { type: 'Scalar', value: chunks.join(''), plain: false };
  }

  private scanBlockScalarIndentation(): { breaks: string[]; maxIndent: number } {
    const breaks: string[] = [];
    let maxIndent = 0;
    while (has(` ${BREAK}`, this.peek())) {
      if (this.peek() !== ' ') breaks.push(this.scanLineBreak());
      else {
        this.forward();
        if (this.column > maxIndent) maxIndent = this.column;
      }
    }
    return { breaks, maxIndent };
  }

  private scanBlockScalarBreaks(indent: number): string[] {
    const chunks: string[] = [];
    while (this.column < indent && this.peek() === ' ') this.forward();
    while (has(BREAK, this.peek())) {
      chunks.push(this.scanLineBreak());
      while (this.column < indent && this.peek() === ' ') this.forward();
    }
    return chunks;
  }

  private static readonly ESCAPES: Record<string, string> = {
    '0': '\0', a: '\x07', b: '\x08', t: '\x09', '\t': '\x09', n: '\x0A', v: '\x0B', f: '\x0C', r: '\x0D', e: '\x1B',
    ' ': ' ', '"': '"', '\\': '\\', '/': '/', N: '\x85', _: '\xA0', L: '\u{2028}', P: '\u{2029}',
  };

  private static readonly ESCAPE_CODES: Record<string, number> = { x: 2, u: 4, U: 8 };

  private scanFlowScalar(double: boolean): Token {
    const chunks: string[] = [];
    const quote = this.peek();
    this.forward();
    chunks.push(...this.scanFlowScalarNonSpaces(double));
    while (this.peek() !== quote) {
      chunks.push(...this.scanFlowScalarSpaces(double));
      chunks.push(...this.scanFlowScalarNonSpaces(double));
    }
    this.forward();
    return { type: 'Scalar', value: chunks.join(''), plain: false };
  }

  private scanFlowScalarNonSpaces(double: boolean): string[] {
    const chunks: string[] = [];
    for (;;) {
      let length = 0;
      while (!has(`'"\\\0 \t${BREAK}`, this.peek(length))) length++;
      if (length) {
        chunks.push(this.prefix(length));
        this.forward(length);
      }
      let ch = this.peek();
      if (!double && ch === "'" && this.peek(1) === "'") {
        chunks.push("'");
        this.forward(2);
      } else if ((double && ch === "'") || (!double && (ch === '"' || ch === '\\'))) {
        chunks.push(ch);
        this.forward();
      } else if (double && ch === '\\') {
        this.forward();
        ch = this.peek();
        if (Object.hasOwn(Scanner.ESCAPES, ch)) {
          chunks.push(Scanner.ESCAPES[ch]);
          this.forward();
        } else if (Object.hasOwn(Scanner.ESCAPE_CODES, ch)) {
          const n = Scanner.ESCAPE_CODES[ch];
          this.forward();
          for (let k = 0; k < n; k++) {
            if (!isHex(this.peek(k))) throw new YamlError(`while scanning a double-quoted scalar: expected escape sequence of ${n} hexadecimal numbers`);
          }
          const code = parseInt(this.prefix(n), 16);
          if (code > 0x10ffff) throw new YamlError('chr() arg not in range(0x110000)');
          chunks.push(String.fromCodePoint(code));
          this.forward(n);
        } else if (has(BREAK, ch)) {
          this.scanLineBreak();
          chunks.push(...this.scanFlowScalarBreaks());
        } else throw new YamlError(`while scanning a double-quoted scalar: found unknown escape character ${JSON.stringify(ch)}`);
      } else return chunks;
    }
  }

  private scanFlowScalarSpaces(_double: boolean): string[] {
    const chunks: string[] = [];
    let length = 0;
    while (has(' \t', this.peek(length))) length++;
    const whitespaces = this.prefix(length);
    this.forward(length);
    const ch = this.peek();
    if (ch === '\0') throw new YamlError('while scanning a quoted scalar: found unexpected end of stream');
    if (has(BREAK, ch)) {
      const lineBreak = this.scanLineBreak();
      const breaks = this.scanFlowScalarBreaks();
      if (lineBreak !== '\n') chunks.push(lineBreak);
      else if (!breaks.length) chunks.push(' ');
      chunks.push(...breaks);
    } else chunks.push(whitespaces);
    return chunks;
  }

  private scanFlowScalarBreaks(): string[] {
    const chunks: string[] = [];
    for (;;) {
      const prefix = this.prefix(3);
      if ((prefix === '---' || prefix === '...') && has(BLANK_END, this.peek(3))) {
        throw new YamlError('while scanning a quoted scalar: found unexpected document separator');
      }
      while (has(' \t', this.peek())) this.forward();
      if (has(BREAK, this.peek())) chunks.push(this.scanLineBreak());
      else return chunks;
    }
  }

  private scanPlain(): Token {
    const chunks: string[] = [];
    const indent = this.indent + 1;
    let spaces: string[] | null = [];
    for (;;) {
      let length = 0;
      if (this.peek() === '#') break;
      for (;;) {
        const ch = this.peek(length);
        if (has(BLANK_END, ch)
          || (ch === ':' && has(BLANK_END + (this.flowLevel ? ',[]{}' : ''), this.peek(length + 1)))
          || (this.flowLevel && has(',?[]{}', ch))) break;
        length++;
      }
      if (length === 0) break;
      this.allowSimpleKey = false;
      chunks.push(...(spaces ?? []));
      chunks.push(this.prefix(length));
      this.forward(length);
      spaces = this.scanPlainSpaces();
      if (!spaces || !spaces.length || this.peek() === '#' || (!this.flowLevel && this.column < indent)) break;
    }
    return { type: 'Scalar', value: chunks.join(''), plain: true };
  }

  /** null where PyYAML returns None (a document marker follows a break). */
  private scanPlainSpaces(): string[] | null {
    const chunks: string[] = [];
    let length = 0;
    while (this.peek(length) === ' ') length++;
    const whitespaces = this.prefix(length);
    this.forward(length);
    const ch = this.peek();
    if (has(BREAK, ch)) {
      const lineBreak = this.scanLineBreak();
      this.allowSimpleKey = true;
      const marker = () => {
        const prefix = this.prefix(3);
        return (prefix === '---' || prefix === '...') && has(BLANK_END, this.peek(3));
      };
      if (marker()) return null;
      const breaks: string[] = [];
      while (has(` ${BREAK}`, this.peek())) {
        if (this.peek() === ' ') this.forward();
        else {
          breaks.push(this.scanLineBreak());
          if (marker()) return null;
        }
      }
      if (lineBreak !== '\n') chunks.push(lineBreak);
      else if (!breaks.length) chunks.push(' ');
      chunks.push(...breaks);
    } else if (whitespaces) chunks.push(whitespaces);
    return chunks;
  }

  private scanTagHandle(): string {
    if (this.peek() !== '!') throw new YamlError("while scanning a tag: expected '!'");
    let length = 1;
    let ch = this.peek(length);
    if (ch !== ' ') {
      while (isWordChar(ch)) {
        length++;
        ch = this.peek(length);
      }
      if (ch !== '!') {
        this.forward(length);
        throw new YamlError("while scanning a tag: expected '!'");
      }
      length++;
    }
    const value = this.prefix(length);
    this.forward(length);
    return value;
  }

  private scanTagUri(): string {
    const chunks: string[] = [];
    let length = 0;
    let ch = this.peek(length);
    while (isWordChar(ch) || has(";/?:@&=+$,_.!~*'()[]%", ch)) {
      if (ch === '%') {
        chunks.push(this.prefix(length));
        this.forward(length);
        length = 0;
        chunks.push(this.scanUriEscapes());
      } else length++;
      ch = this.peek(length);
    }
    if (length) {
      chunks.push(this.prefix(length));
      this.forward(length);
    }
    if (!chunks.length) throw new YamlError('while parsing a tag: expected URI');
    return chunks.join('');
  }

  private scanUriEscapes(): string {
    const codes: number[] = [];
    while (this.peek() === '%') {
      this.forward();
      for (let k = 0; k < 2; k++) if (!isHex(this.peek(k))) throw new YamlError('while scanning a tag: expected URI escape sequence of 2 hexadecimal numbers');
      codes.push(parseInt(this.prefix(2), 16));
      this.forward(2);
    }
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(codes));
    } catch {
      throw new YamlError('while scanning a tag: invalid utf-8 in a URI escape');
    }
  }

  private scanLineBreak(): string {
    const ch = this.peek();
    if (has('\r\n\x85', ch)) {
      if (this.prefix(2) === '\r\n') this.forward(2);
      else this.forward();
      return '\n';
    }
    if (ch === '\u{2028}' || ch === '\u{2029}') {
      this.forward();
      return ch;
    }
    return '';
  }
}

// Nodes.

const TAG = 'tag:yaml.org,2002:';
type Node =
  | { kind: 'scalar'; tag: string; value: string }
  | { kind: 'seq'; tag: string; items: Node[] }
  | { kind: 'map'; tag: string; pairs: [Node, Node][] };

/** PyYAML's implicit resolvers, by first character, in the order it tries them. */
const BOOL = /^(?:yes|Yes|YES|no|No|NO|true|True|TRUE|false|False|FALSE|on|On|ON|off|Off|OFF)$/;
const FLOAT = /^(?:[-+]?(?:[0-9][0-9_]*)\.[0-9_]*(?:[eE][-+][0-9]+)?|\.[0-9][0-9_]*(?:[eE][-+][0-9]+)?|[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+\.[0-9_]*|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/;
const INT = /^(?:[-+]?0b[0-1_]+|[-+]?0[0-7_]+|[-+]?(?:0|[1-9][0-9_]*)|[-+]?0x[0-9a-fA-F_]+|[-+]?[1-9][0-9_]*(?::[0-5]?[0-9])+)$/;
const NULL = /^(?:~|null|Null|NULL|)$/;
const TIMESTAMP = /^(?:[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]|[0-9][0-9][0-9][0-9]-[0-9][0-9]?-[0-9][0-9]?(?:[Tt]|[ \t]+)[0-9][0-9]?:[0-9][0-9]:[0-9][0-9](?:\.[0-9]*)?(?:[ \t]*(?:Z|[-+][0-9][0-9]?(?::[0-9][0-9])?))?)$/;

function resolversFor(first: string): [string, RegExp][] {
  if (first === '') return [['null', NULL]];
  if (first >= '0' && first <= '9' && first.length === 1) return [['float', FLOAT], ['int', INT], ['timestamp', TIMESTAMP]];
  if (first === '-' || first === '+') return [['float', FLOAT], ['int', INT]];
  if (first === '.') return [['float', FLOAT]];
  if ('yYtTfFoO'.includes(first)) return [['bool', BOOL]];
  if (first === 'n' || first === 'N') return [['bool', BOOL], ['null', NULL]];
  if (first === '~') return [['null', NULL]];
  if (first === '<') return [['merge', /^(?:<<)$/]];
  if (first === '=') return [['value', /^(?:=)$/]];
  return [];
}

function resolveScalar(value: string, implicit: boolean): string {
  if (implicit) {
    for (const [name, regexp] of resolversFor(value === '' ? '' : Array.from(value)[0])) if (regexp.test(value)) return TAG + name;
  }
  return `${TAG}str`;
}

const DEFAULT_HANDLES: Record<string, string> = { '!': '!', '!!': TAG };

class Composer {
  private handles: Record<string, string> = DEFAULT_HANDLES;
  private anchors = new Map<string, Node>();

  constructor(private readonly s: Scanner) {}

  private expect(type: TokenType): Token {
    if (!this.s.check(type)) throw new YamlError(`expected ${type}, but found ${this.s.peekToken()?.type}`);
    return this.s.getToken();
  }

  /** get_single_node: one document, or null for an empty stream. */
  single(): Node | null {
    this.expect('StreamStart');
    let document: Node | null = null;
    if (!this.s.check('Directive', 'DocumentStart', 'StreamEnd')) {
      this.handles = DEFAULT_HANDLES;
      document = this.document(false);
    } else {
      while (this.s.check('DocumentEnd')) this.s.getToken();
      if (!this.s.check('StreamEnd')) document = this.document(true);
    }
    if (document) {
      while (this.s.check('DocumentEnd')) this.s.getToken();
      if (!this.s.check('StreamEnd')) throw new YamlError('expected a single document in the stream');
    }
    this.expect('StreamEnd');
    return document;
  }

  private document(explicit: boolean): Node {
    let node: Node;
    if (explicit) {
      this.directives();
      this.expect('DocumentStart');
      node = this.s.check('Directive', 'DocumentStart', 'DocumentEnd', 'StreamEnd') ? this.empty() : this.node(true, false);
    } else node = this.node(true, false);
    if (this.s.check('DocumentEnd')) this.s.getToken();
    this.anchors = new Map();
    return node;
  }

  private directives(): void {
    let version: [number, number] | null = null;
    const handles: Record<string, string> = {};
    while (this.s.check('Directive')) {
      const { directive } = this.s.getToken();
      if (directive!.name === 'YAML') {
        if (version) throw new YamlError('found duplicate YAML directive');
        if (directive!.version![0] !== 1) throw new YamlError('found incompatible YAML document (version 1.* is required)');
        version = directive!.version!;
      } else if (directive!.name === 'TAG') {
        if (Object.hasOwn(handles, directive!.handle!)) throw new YamlError(`duplicate tag handle ${directive!.handle}`);
        handles[directive!.handle!] = directive!.prefix!;
      }
    }
    this.handles = { ...handles };
    for (const key of Object.keys(DEFAULT_HANDLES)) if (!Object.hasOwn(this.handles, key)) this.handles[key] = DEFAULT_HANDLES[key];
  }

  private empty(): Node {
    return { kind: 'scalar', tag: resolveScalar('', true), value: '' };
  }

  private node(block: boolean, indentlessSequence: boolean): Node {
    if (this.s.check('Alias')) {
      const name = this.s.getToken().value!;
      const node = this.anchors.get(name);
      if (!node) throw new YamlError(`found undefined alias ${JSON.stringify(name)}`);
      return node;
    }
    let anchor: string | null = null;
    let rawTag: [string | null, string] | null = null;
    if (this.s.check('Anchor')) {
      anchor = this.s.getToken().value!;
      if (this.s.check('Tag')) rawTag = this.s.getToken().tag!;
    } else if (this.s.check('Tag')) {
      rawTag = this.s.getToken().tag!;
      if (this.s.check('Anchor')) anchor = this.s.getToken().value!;
    }
    let tag: string | null = null;
    if (rawTag) {
      const [handle, suffix] = rawTag;
      if (handle !== null) {
        if (!Object.hasOwn(this.handles, handle)) throw new YamlError(`found undefined tag handle ${JSON.stringify(handle)}`);
        tag = this.handles[handle] + suffix;
      } else tag = suffix;
    }
    if (anchor !== null && this.anchors.has(anchor)) throw new YamlError(`found duplicate anchor ${JSON.stringify(anchor)}`);
    const implicit = tag === null || tag === '!';
    const register = <T extends Node>(node: T): T => {
      if (anchor !== null) this.anchors.set(anchor, node);
      return node;
    };
    const seq = (): Extract<Node, { kind: 'seq' }> => register({ kind: 'seq', tag: implicit ? `${TAG}seq` : tag!, items: [] });
    const map = (): Extract<Node, { kind: 'map' }> => register({ kind: 'map', tag: implicit ? `${TAG}map` : tag!, pairs: [] });

    if (indentlessSequence && this.s.check('BlockEntry')) {
      const node = seq();
      while (this.s.check('BlockEntry')) {
        this.s.getToken();
        node.items.push(this.s.check('BlockEntry', 'Key', 'Value', 'BlockEnd') ? this.empty() : this.node(true, false));
      }
      return node;
    }
    if (this.s.check('Scalar')) {
      const token = this.s.getToken();
      const plainImplicit = (token.plain && tag === null) || tag === '!';
      return register({ kind: 'scalar', tag: implicit ? resolveScalar(token.value!, plainImplicit) : tag!, value: token.value! });
    }
    if (this.s.check('FlowSequenceStart')) return this.flowSequence(seq());
    if (this.s.check('FlowMappingStart')) return this.flowMapping(map());
    if (block && this.s.check('BlockSequenceStart')) return this.blockSequence(seq());
    if (block && this.s.check('BlockMappingStart')) return this.blockMapping(map());
    if (anchor !== null || tag !== null) return register({ kind: 'scalar', tag: implicit ? resolveScalar('', true) : tag!, value: '' });
    throw new YamlError(`while parsing a ${block ? 'block' : 'flow'} node: expected the node content, but found ${this.s.peekToken()?.type}`);
  }

  private blockSequence(node: Extract<Node, { kind: 'seq' }>): Node {
    this.s.getToken();
    for (;;) {
      if (this.s.check('BlockEntry')) {
        this.s.getToken();
        node.items.push(this.s.check('BlockEntry', 'BlockEnd') ? this.empty() : this.node(true, false));
        continue;
      }
      if (!this.s.check('BlockEnd')) throw new YamlError(`while parsing a block collection: expected <block end>, but found ${this.s.peekToken()?.type}`);
      this.s.getToken();
      return node;
    }
  }

  private blockMapping(node: Extract<Node, { kind: 'map' }>): Node {
    this.s.getToken();
    for (;;) {
      let key: Node;
      if (this.s.check('Key')) {
        this.s.getToken();
        key = this.s.check('Key', 'Value', 'BlockEnd') ? this.empty() : this.node(true, true);
      } else if (this.s.check('BlockEnd')) {
        this.s.getToken();
        return node;
      } else throw new YamlError(`while parsing a block mapping: expected <block end>, but found ${this.s.peekToken()?.type}`);
      let value: Node;
      if (this.s.check('Value')) {
        this.s.getToken();
        value = this.s.check('Key', 'Value', 'BlockEnd') ? this.empty() : this.node(true, true);
      } else value = this.empty();
      node.pairs.push([key, value]);
    }
  }

  private flowSequence(node: Extract<Node, { kind: 'seq' }>): Node {
    this.s.getToken();
    let first = true;
    while (!this.s.check('FlowSequenceEnd')) {
      if (!first) {
        if (this.s.check('FlowEntry')) this.s.getToken();
        else throw new YamlError(`while parsing a flow sequence: expected ',' or ']', but got ${this.s.peekToken()?.type}`);
      }
      first = false;
      if (this.s.check('Key')) {
        this.s.getToken();
        const pair: { kind: 'map'; tag: string; pairs: [Node, Node][] } = { kind: 'map', tag: `${TAG}map`, pairs: [] };
        const key = this.s.check('Value', 'FlowEntry', 'FlowSequenceEnd') ? this.empty() : this.node(false, false);
        let value: Node;
        if (this.s.check('Value')) {
          this.s.getToken();
          value = this.s.check('FlowEntry', 'FlowSequenceEnd') ? this.empty() : this.node(false, false);
        } else value = this.empty();
        pair.pairs.push([key, value]);
        node.items.push(pair);
      } else if (!this.s.check('FlowSequenceEnd')) node.items.push(this.node(false, false));
    }
    this.s.getToken();
    return node;
  }

  private flowMapping(node: Extract<Node, { kind: 'map' }>): Node {
    this.s.getToken();
    let first = true;
    while (!this.s.check('FlowMappingEnd')) {
      if (!first) {
        if (this.s.check('FlowEntry')) this.s.getToken();
        else throw new YamlError(`while parsing a flow mapping: expected ',' or '}', but got ${this.s.peekToken()?.type}`);
      }
      first = false;
      if (this.s.check('Key')) {
        this.s.getToken();
        const key = this.s.check('Value', 'FlowEntry', 'FlowMappingEnd') ? this.empty() : this.node(false, false);
        let value: Node;
        if (this.s.check('Value')) {
          this.s.getToken();
          value = this.s.check('FlowEntry', 'FlowMappingEnd') ? this.empty() : this.node(false, false);
        } else value = this.empty();
        node.pairs.push([key, value]);
      } else if (!this.s.check('FlowMappingEnd')) {
        const key = this.node(false, false);
        node.pairs.push([key, this.empty()]);
      }
    }
    this.s.getToken();
    return node;
  }
}

// Constructor.

const BOOLS: Record<string, boolean> = { yes: true, no: false, true: true, false: false, on: true, off: false };
const TIMESTAMP_PARTS = /^([0-9][0-9][0-9][0-9])-([0-9][0-9]?)-([0-9][0-9]?)(?:(?:[Tt]|[ \t]+)([0-9][0-9]?):([0-9][0-9]):([0-9][0-9])(?:\.([0-9]*))?(?:[ \t]*(Z|([-+])([0-9][0-9]?)(?::([0-9][0-9]))?))?)?$/;

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

function timestamp(text: string): PyDate {
  const m = TIMESTAMP_PARTS.exec(text);
  if (!m) throw new YamlError(`could not construct a timestamp from ${JSON.stringify(text)}`);
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const days = [31, year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > days[month - 1]) throw new YamlError('day is out of range for month');
  const date = `${pad(year, 4)}-${pad(month)}-${pad(day)}`;
  if (!m[4]) return new PyDate(date);
  const [hour, minute, second] = [Number(m[4]), Number(m[5]), Number(m[6])];
  if (hour > 23 || minute > 59 || second > 59) throw new YamlError('hour, minute or second out of range');
  let text2 = `${date} ${pad(hour)}:${pad(minute)}:${pad(second)}`;
  const fraction = m[7] ? m[7].slice(0, 6).padEnd(6, '0') : '';
  if (fraction && Number(fraction)) text2 += `.${fraction}`;
  if (m[9]) {
    const tzHour = Number(m[10]);
    const tzMinute = Number(m[11] ?? 0);
    if (tzHour * 60 + tzMinute >= 24 * 60) throw new YamlError('offset must be a timedelta strictly between -timedelta(hours=24) and timedelta(hours=24)');
    const total = tzHour * 60 + tzMinute;
    text2 += total === 0 ? '+00:00' : `${m[9] === '-' ? '-' : '+'}${pad(Math.floor(total / 60))}:${pad(total % 60)}`;
  } else if (m[8]) text2 += '+00:00';
  return new PyDate(text2);
}

function int(text: string): bigint {
  let value = text.replace(/_/g, '');
  let sign = 1n;
  if (value[0] === '-') sign = -1n;
  if (value[0] === '+' || value[0] === '-') value = value.slice(1);
  const parse = (digits: string, base: number, prefix: string): bigint => {
    if (!digits || !new RegExp(`^[${base === 2 ? '01' : base === 8 ? '0-7' : base === 16 ? '0-9a-fA-F' : '0-9'}]+$`).test(digits)) {
      throw new YamlError(`invalid literal for int() with base ${base}: ${JSON.stringify(digits)}`);
    }
    return BigInt(prefix + digits);
  };
  if (value === '0') return 0n;
  if (value.startsWith('0b')) return sign * parse(value.slice(2), 2, '0b');
  if (value.startsWith('0x')) return sign * parse(value.slice(2), 16, '0x');
  if (value[0] === '0') return sign * parse(value, 8, '0o');
  if (value.includes(':')) {
    let total = 0n;
    let base = 1n;
    for (const part of value.split(':').reverse()) {
      total += parse(part, 10, '') * base;
      base *= 60n;
    }
    return sign * total;
  }
  return sign * parse(value, 10, '');
}

function float(text: string): number {
  let value = text.replace(/_/g, '').toLowerCase();
  let sign = 1;
  if (value[0] === '-') sign = -1;
  if (value[0] === '+' || value[0] === '-') value = value.slice(1);
  if (value === '.inf') return sign * Infinity;
  if (value === '.nan') return NaN;
  const parse = (part: string) => {
    if (!/^(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:e[-+]?[0-9]+)?$/.test(part)) throw new YamlError(`could not convert string to float: ${JSON.stringify(part)}`);
    return Number(part);
  };
  if (value.includes(':')) {
    let total = 0;
    let base = 1;
    for (const part of value.split(':').reverse()) {
      total += parse(part) * base;
      base *= 60;
    }
    return sign * total;
  }
  return sign * parse(value);
}

function binary(text: string): PyBytes {
  if (!/^\p{ASCII}*$/u.test(text)) throw new YamlError('failed to convert base64 data into ascii');
  const clean = text.replace(/[^A-Za-z0-9+/=]/g, '');
  const data = clean.replace(/=+$/, '');
  if (data.includes('=') || data.length % 4 === 1) throw new YamlError('failed to decode base64 data');
  if (data.length % 4 !== 0 && clean.length - data.length < (4 - (data.length % 4)) % 4) throw new YamlError('failed to decode base64 data: Incorrect padding');
  return new PyBytes(new Uint8Array(Buffer.from(data, 'base64')));
}

class Constructor {
  private readonly built = new Map<Node, PyValue>();

  construct(node: Node): PyValue {
    if (this.built.has(node)) return this.built.get(node)!;
    switch (node.tag) {
      case `${TAG}null`: return this.keep(node, (this.scalar(node), null));
      case `${TAG}bool`: {
        const value = BOOLS[this.scalar(node).toLowerCase()];
        if (value === undefined) throw new YamlError(`not a bool: ${JSON.stringify(this.scalar(node))}`);
        return this.keep(node, value);
      }
      case `${TAG}int`: return this.keep(node, int(this.scalar(node)));
      case `${TAG}float`: return this.keep(node, float(this.scalar(node)));
      case `${TAG}binary`: return this.keep(node, binary(this.scalar(node)));
      case `${TAG}timestamp`: return this.keep(node, timestamp(this.scalar(node)));
      case `${TAG}str`: return this.keep(node, this.scalar(node));
      case `${TAG}seq`: {
        if (node.kind !== 'seq') throw new YamlError(`expected a sequence node, but found ${node.kind}`);
        const out: PyValue[] = [];
        this.built.set(node, out);
        for (const item of node.items) out.push(this.construct(item));
        return out;
      }
      case `${TAG}map`: {
        if (node.kind !== 'map') throw new YamlError(`expected a mapping node, but found ${node.kind}`);
        const out = new Map<PyValue, PyValue>();
        this.built.set(node, out);
        this.flatten(node);
        for (const [keyNode, valueNode] of node.pairs) {
          const key = this.construct(keyNode);
          if (Array.isArray(key) || key instanceof Map) throw new YamlError('while constructing a mapping: found unhashable key');
          out.set(key, this.construct(valueNode));
        }
        return out;
      }
      default:
        throw new YamlError(`could not determine a constructor for the tag ${JSON.stringify(node.tag)}`);
    }
  }

  private keep(node: Node, value: PyValue): PyValue {
    this.built.set(node, value);
    return value;
  }

  /** SafeConstructor.construct_scalar: a mapping stands for its `=` value. */
  private scalar(node: Node): string {
    if (node.kind === 'map') {
      for (const [key, value] of node.pairs) if (key.tag === `${TAG}value`) return this.scalar(value);
    }
    if (node.kind !== 'scalar') throw new YamlError(`expected a scalar node, but found ${node.kind}`);
    return node.value;
  }

  /** Merge keys (`<<`) as SafeConstructor.flatten_mapping applies them. */
  private flatten(node: Extract<Node, { kind: 'map' }>): void {
    const merge: [Node, Node][] = [];
    let index = 0;
    while (index < node.pairs.length) {
      const [key, value] = node.pairs[index];
      if (key.tag === `${TAG}merge`) {
        node.pairs.splice(index, 1);
        if (value.kind === 'map') {
          this.flatten(value);
          merge.push(...value.pairs);
        } else if (value.kind === 'seq') {
          const submerge: [Node, Node][][] = [];
          for (const sub of value.items) {
            if (sub.kind !== 'map') throw new YamlError(`while constructing a mapping: expected a mapping for merging, but found ${sub.kind}`);
            this.flatten(sub);
            submerge.push(sub.pairs);
          }
          for (const pairs of submerge.reverse()) merge.push(...pairs);
        } else throw new YamlError(`while constructing a mapping: expected a mapping or list of mappings for merging, but found ${value.kind}`);
      } else {
        if (key.tag === `${TAG}value`) key.tag = `${TAG}str`;
        index++;
      }
    }
    if (merge.length) node.pairs = [...merge, ...node.pairs];
  }
}

/** `yaml.safe_load(text)`; a YamlError wherever PyYAML raises. */
export function safeLoad(text: string): PyValue {
  const node = new Composer(new Scanner(text)).single();
  return node === null ? null : new Constructor().construct(node);
}
