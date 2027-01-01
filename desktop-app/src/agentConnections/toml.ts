// A TOML reader for the subset Codex's config.toml uses: tables, dotted and quoted keys, strings,
// numbers, booleans, arrays over several lines and inline tables. A statement it can't read is skipped.

export type TomlValue = string | number | boolean | TomlValue[] | { [key: string]: TomlValue };
export type TomlTable = { [key: string]: TomlValue };

class TomlReader {
  private at = 0;

  constructor(private readonly text: string, private readonly skipped: () => void = () => undefined) {}

  read(): TomlTable {
    const root: TomlTable = {};
    let current = root;
    while (this.at < this.text.length) {
      this.skipBlank();
      if (this.at >= this.text.length) break;
      const start = this.at;
      try {
        if (this.text[this.at] === '[') {
          const array = this.text.startsWith('[[', this.at);
          this.at += array ? 2 : 1;
          const keys = this.keyPath();
          this.expect(array ? ']]' : ']');
          current = this.table(root, keys, array);
        } else {
          const keys = this.keyPath();
          this.expect('=');
          const value = this.value();
          this.assign(current, keys, value);
        }
        this.endOfLine();
      } catch {
        this.skipped();
        this.at = Math.max(start + 1, this.at);
        this.skipLine();
      }
    }
    return root;
  }

  private table(root: TomlTable, keys: string[], array: boolean): TomlTable {
    let node = root;
    for (const [i, key] of keys.entries()) {
      const last = i === keys.length - 1;
      const existing = node[key];
      if (last && array) {
        const list = Array.isArray(existing) ? existing : (node[key] = []);
        const fresh: TomlTable = {};
        list.push(fresh);
        return fresh;
      }
      if (Array.isArray(existing)) {
        const tail = existing[existing.length - 1];
        if (tail && typeof tail === 'object' && !Array.isArray(tail)) {
          node = tail;
          continue;
        }
      }
      if (existing && typeof existing === 'object' && !Array.isArray(existing)) node = existing;
      else node = node[key] = {};
    }
    return node;
  }

  private assign(table: TomlTable, keys: string[], value: TomlValue): void {
    let node = table;
    for (const key of keys.slice(0, -1)) {
      const existing = node[key];
      node = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : (node[key] = {});
    }
    node[keys[keys.length - 1]] = value;
  }

  private keyPath(): string[] {
    const keys: string[] = [];
    for (;;) {
      this.skipSpaces();
      const c = this.text[this.at];
      if (c === '"' || c === "'") keys.push(this.string());
      else {
        const match = /^[A-Za-z0-9_-]+/.exec(this.text.slice(this.at));
        if (!match) throw new Error('key');
        keys.push(match[0]);
        this.at += match[0].length;
      }
      this.skipSpaces();
      if (this.text[this.at] !== '.') return keys;
      this.at++;
    }
  }

  private value(): TomlValue {
    this.skipSpaces();
    const c = this.text[this.at];
    if (c === '"' || c === "'") return this.string();
    if (c === '[') return this.array();
    if (c === '{') return this.inlineTable();
    const match = /^[^\s,\]}#]+/.exec(this.text.slice(this.at));
    if (!match) throw new Error('value');
    this.at += match[0].length;
    const raw = match[0];
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    const number = Number(raw.replace(/_/g, ''));
    if (/^[+-]?(\d|0x|0o|0b)/.test(raw) && !Number.isNaN(number)) return number;
    return raw;
  }

  private string(): string {
    const quote = this.text[this.at];
    const triple = this.text.startsWith(quote.repeat(3), this.at);
    const closer = triple ? quote.repeat(3) : quote;
    this.at += closer.length;
    if (triple && this.text[this.at] === '\n') this.at++;
    let out = '';
    while (this.at < this.text.length) {
      if (this.text.startsWith(closer, this.at)) {
        this.at += closer.length;
        return out;
      }
      const c = this.text[this.at++];
      if (quote === '"' && c === '\\') {
        const e = this.text[this.at++];
        if (e === 'n') out += '\n';
        else if (e === 't') out += '\t';
        else if (e === 'r') out += '\r';
        else if (e === 'u' || e === 'U') {
          const width = e === 'u' ? 4 : 8;
          out += String.fromCodePoint(parseInt(this.text.slice(this.at, this.at + width), 16));
          this.at += width;
        } else if (e === '\n' && triple) this.skipBlank();
        else out += e;
      } else if (!triple && c === '\n') throw new Error('unterminated string');
      else out += c;
    }
    throw new Error('unterminated string');
  }

  private array(): TomlValue[] {
    this.expect('[');
    const items: TomlValue[] = [];
    for (;;) {
      this.skipBlank();
      if (this.text[this.at] === ']') {
        this.at++;
        return items;
      }
      items.push(this.value());
      this.skipBlank();
      if (this.text[this.at] === ',') this.at++;
    }
  }

  private inlineTable(): TomlTable {
    this.expect('{');
    const table: TomlTable = {};
    for (;;) {
      this.skipBlank();
      if (this.text[this.at] === '}') {
        this.at++;
        return table;
      }
      const keys = this.keyPath();
      this.expect('=');
      this.assign(table, keys, this.value());
      this.skipBlank();
      if (this.text[this.at] === ',') this.at++;
    }
  }

  private expect(token: string): void {
    this.skipSpaces();
    if (!this.text.startsWith(token, this.at)) throw new Error(`expected ${token}`);
    this.at += token.length;
  }

  private endOfLine(): void {
    this.skipSpaces();
    if (this.text[this.at] === '#') this.skipLine();
    else if (this.at < this.text.length && this.text[this.at] !== '\n' && this.text[this.at] !== '\r') throw new Error('trailing text');
  }

  private skipSpaces(): void {
    while (this.at < this.text.length && (this.text[this.at] === ' ' || this.text[this.at] === '\t')) this.at++;
  }

  /** Whitespace, newlines and comments. */
  private skipBlank(): void {
    for (;;) {
      while (this.at < this.text.length && /\s/.test(this.text[this.at])) this.at++;
      if (this.text[this.at] !== '#') return;
      this.skipLine();
    }
  }

  private skipLine(): void {
    while (this.at < this.text.length && this.text[this.at] !== '\n') this.at++;
    if (this.at < this.text.length) this.at++;
  }
}

/** `skipped` hears each statement that couldn't be read. */
export function parseToml(text: string, skipped?: () => void): TomlTable {
  return new TomlReader(text.replace(/\r\n/g, '\n'), skipped).read();
}
