import fs from 'fs';
import path from 'path';

/** A small JSON file in the app's user data folder, written whole through a temporary file. */
export class JsonFile<T> {
  constructor(private readonly filePath: string, private readonly empty: () => T) {}

  read(): T {
    try {
      return JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as T;
    } catch {
      return this.empty();
    }
  }

  write(value: T): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temporary, this.filePath);
  }

  remove(): void {
    fs.rmSync(this.filePath, { force: true });
  }
}
