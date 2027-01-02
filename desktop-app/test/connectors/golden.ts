import fs from 'fs';
import path from 'path';

/** The fixtures fixtures/generate.py wrote by running the cloud's Python. */
export function golden<T>(name: string): T {
  return JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'golden', name), 'utf8')) as T;
}
