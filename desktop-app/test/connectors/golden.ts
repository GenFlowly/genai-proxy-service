import fs from 'fs';
import path from 'path';
import { floatRepr, PyBytes, PyDate, PyValue } from '../../src/connectors/py';

/** The fixtures fixtures/generate.py wrote by running the cloud's Python. */
export function golden<T>(name: string): T {
  return JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'golden', name), 'utf8')) as T;
}

/** A fixture file, by its path under fixtures/. */
export function fixture(name: string): string {
  return fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
}

/** A value in generate.py's `tagged` form, so ints, floats, key types and dates compare exactly. */
export function tagged(value: PyValue): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'bigint') return { int: value.toString() };
  if (typeof value === 'number') return { float: floatRepr(value) };
  if (Array.isArray(value)) return value.map(tagged);
  if (value instanceof Map) return { dict: [...value].map(([k, v]) => [tagged(k), tagged(v)]) };
  if (value instanceof PyDate) return { date: value.text };
  if (value instanceof PyBytes) return { bytes: Buffer.from(value.bytes).toString('base64') };
  throw new Error('not a Python value');
}
