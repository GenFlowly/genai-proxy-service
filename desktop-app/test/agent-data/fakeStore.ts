import fs from 'fs';
import os from 'os';
import path from 'path';
import type { ImportContext } from '../../src/agent-data/importers/types';
import type { ImportProgress } from '../../src/agent-data/model';
import { vendorHomes } from '../../src/agent-data/paths';
import { AgentDataStore } from '../../src/agent-data/store';
import type { FakeHome } from './fakeHomes';

/** A store in a temporary folder, and an import context over a fake home, for importer tests. */
export function fakeContext(home: FakeHome, overrides: Partial<ImportContext> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-data-store-'));
  const store = new AgentDataStore(path.join(root, 'agent-data'));
  const progress: ImportProgress[] = [];
  const logs: { event: string; fields?: Record<string, unknown> }[] = [];
  let cancelled = false;
  const context: ImportContext = {
    store,
    homes: vendorHomes({}, home.root, home.root),
    progress: (p) => progress.push(p as ImportProgress),
    cancelled: () => cancelled,
    log: (event, fields) => logs.push({ event, fields }),
    now: () => new Date('2026-12-21T12:00:00.000Z'),
    ...overrides,
  };
  return {
    store,
    context,
    progress,
    logs,
    cancel: () => {
      cancelled = true;
    },
    cleanup: () => {
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}
