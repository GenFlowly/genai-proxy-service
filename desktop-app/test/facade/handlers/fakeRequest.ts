import fs from 'fs';
import os from 'os';
import path from 'path';
import { BuildStore, LOCAL_PARTITION } from '../../../src/store/buildStore';
import type { FacadeRequest, Handler, HostIdentity } from '../../../src/facade/types';
import shapes from './fixtures/proxyShapes.json';

/** A store in a temporary folder, with a clock that moves a second per call so listings order deterministically. */
export function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handlers-'));
  let t = Date.UTC(2026, 11, 22, 12, 0, 0);
  const store = new BuildStore(path.join(dir, 'agent-data', 'index.sqlite'), { now: () => new Date((t += 1000)) });
  return {
    store,
    file: store.file,
    cleanup: () => {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export const LOCAL_IDENTITY: HostIdentity = { mode: 'local', user: { id: 'local', name: 'This Mac' } };

export interface FakeRequestInit {
  method?: string;
  path?: string;
  query?: Record<string, string>;
  body?: unknown;
  partition?: string;
  identity?: HostIdentity;
}

/** One API call as a handler sees it. */
export function fakeRequest(init: FakeRequestInit = {}): FacadeRequest {
  const query = new URLSearchParams(init.query ?? {});
  const path = init.path ?? '/v1/test';
  const url = new URL(`unbiase-app://app/api${path}${query.size ? `?${query}` : ''}`);
  const text = init.body === undefined ? '' : typeof init.body === 'string' ? init.body : JSON.stringify(init.body);
  return {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    url,
    path,
    query,
    headers: new Headers(),
    identity: init.identity ?? LOCAL_IDENTITY,
    partition: init.partition ?? LOCAL_PARTITION,
    text: async () => text,
    json: async <T>() => {
      try {
        return text ? (JSON.parse(text) as T) : null;
      } catch {
        return null;
      }
    },
  };
}

/** Calls a handler and parses its JSON answer. */
export async function call(handler: Handler, init: FakeRequestInit = {}, params: Record<string, string> = {}): Promise<{ status: number; body: unknown }> {
  const response = await handler(fakeRequest(init), params);
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

type Shape = string | Shape[] | { [key: string]: Shape };

/**
 * Checks a response against a recorded proxy shape: the same keys, each value of the recorded
 * type. A leaf names a type (`string`, `number`, `boolean`, `null`, `any`, or a `|` union), a
 * one-element array is the shape of every element, an empty array is any array.
 */
export function expectShape(actual: unknown, shape: Shape, at = '$'): void {
  if (typeof shape === 'string') {
    const allowed = shape.split('|');
    const type = actual === null ? 'null' : Array.isArray(actual) ? 'array' : typeof actual;
    if (!allowed.includes('any') && !allowed.includes(type)) throw new Error(`${at}: expected ${shape}, got ${type} (${JSON.stringify(actual)})`);
    return;
  }
  if (Array.isArray(shape)) {
    if (!Array.isArray(actual)) throw new Error(`${at}: expected an array, got ${JSON.stringify(actual)}`);
    if (shape.length) actual.forEach((item, i) => expectShape(item, shape[0], `${at}[${i}]`));
    return;
  }
  if (!actual || typeof actual !== 'object' || Array.isArray(actual)) throw new Error(`${at}: expected an object, got ${JSON.stringify(actual)}`);
  const expectedKeys = Object.keys(shape).filter((k) => !k.startsWith('$')).sort();
  const actualKeys = Object.keys(actual as object).sort();
  if (expectedKeys.join(',') !== actualKeys.join(',')) throw new Error(`${at}: keys ${JSON.stringify(actualKeys)} differ from the proxy's ${JSON.stringify(expectedKeys)}`);
  for (const key of expectedKeys) expectShape((actual as Record<string, unknown>)[key], shape[key], `${at}.${key}`);
}

/** The recorded proxy shape by name (fixtures/proxyShapes.json). */
export function proxyShape(name: keyof typeof shapes): Shape {
  return shapes[name] as unknown as Shape;
}
