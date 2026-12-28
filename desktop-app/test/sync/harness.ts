import fs from 'fs';
import os from 'os';
import path from 'path';
import type { HostIdentity, HostUser } from '../../src/facade/types';
import { mcpSecrets, MemoryVault } from '../../src/runner/secrets';
import { BuildStore } from '../../src/store/buildStore';
import { SyncClient } from '../../src/sync/syncClient';
import { SyncEngine, SyncEngineDeps, SyncStatus, ThisMac } from '../../src/sync/syncEngine';
import { attachableConnectorKeys, attachableVendorKeys } from '../../src/sync/attachKeys';
import { connectorKeys } from '../helpers/connectorKeys';
import { FakeSyncServer } from './fakeSyncServer';

export const NOW = Date.parse('2026-12-22T10:00:00.000Z');
export const USER: HostUser = { id: '11111111-1111-4111-8111-111111111111', name: 'Neel K', email: 'n@example.com' };
export const OTHER: HostUser = { id: '22222222-2222-4222-8222-222222222222', name: 'Someone Else' };
export const LOCAL: HostIdentity = { mode: 'local', user: { id: 'local', name: 'This Mac' } };
/** This Mac, as the runner and the bridge name it. */
export const DEVICE = { id: '00000000-0000-4000-8000-000000000000', name: 'Neel’s MacBook Pro' };

/** A coding agent as the proxy serves it, the one shape the server takes. */
export function codingAgentSpec(graphId: string, name = 'Fixer'): Record<string, unknown> {
  return { graphId, name, isDefault: false, entryPoint: 'n1', maxIterations: 1, edges: '', nodes: [{ nodeId: 'n1', nodeType: 'CODING_AGENT', name: 'Code', config: '{}' }] };
}

/** Timers under the test's hand: nothing fires until `advance`. */
export class FakeTimers {
  now = NOW;
  private queue: { at: number; fn: () => void; id: number }[] = [];
  private nextId = 1;

  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.queue.push({ at: this.now + ms, fn, id });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.queue = this.queue.filter((t) => t.id !== handle);
  }

  pending(): number[] {
    return this.queue.map((t) => t.at - this.now).sort((a, b) => a - b);
  }

  /** Moves the clock, firing what comes due in order, and lets the work each started settle. */
  async advance(ms: number): Promise<void> {
    const target = this.now + ms;
    for (;;) {
      const due = this.queue.filter((t) => t.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.queue = this.queue.filter((t) => t !== due);
      this.now = due.at;
      due.fn();
      await settle();
    }
    this.now = target;
  }
}

/** Lets every pending promise and I/O turn run. */
export async function settle(turns = 20): Promise<void> {
  for (let i = 0; i < turns; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** Waits for a condition, polling, up to a few seconds. */
export async function waitFor(check: () => boolean, what = 'condition', timeoutMs = 5_000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export class FakeIdentity {
  private current: HostIdentity;
  private readonly listeners: ((identity: HostIdentity) => void)[] = [];
  detachedFlag = false;
  reconnect = jest.fn(async () => {
    if (this.current.mode === 'cached') this.set({ mode: 'signedIn', user: this.current.user });
  });
  tokenRejected = jest.fn(async () => undefined);
  signOut = jest.fn(async () => this.set(LOCAL));

  constructor(initial: HostIdentity = LOCAL) {
    this.current = initial;
  }

  state(): HostIdentity {
    return this.current;
  }

  onChange(listener: (identity: HostIdentity) => void): () => void {
    this.listeners.push(listener);
    return () => {
      const at = this.listeners.indexOf(listener);
      if (at >= 0) this.listeners.splice(at, 1);
    };
  }

  detached(): boolean {
    return this.detachedFlag;
  }

  set(identity: HostIdentity): void {
    this.current = identity;
    for (const listener of [...this.listeners]) listener(identity);
  }

  async token(): Promise<string | null> {
    return this.current.mode === 'signedIn' ? ['test', 'token'].join('-') : null;
  }
}

export interface Harness {
  server: FakeSyncServer;
  store: BuildStore;
  identity: FakeIdentity;
  timers: FakeTimers;
  engine: SyncEngine;
  client: SyncClient;
  log: jest.Mock;
  statuses: SyncStatus[];
  online: { value: boolean };
  clock: { now: number };
  /** The vault this Mac's part reads (with `mac`): connectors' keys and Mac-run servers' secrets. */
  vault: MemoryVault;
  cleanup(): void;
}

/** This Mac's part of the settings sync over a vault in memory. */
export function thisMac(vault: MemoryVault, store: BuildStore, device = DEVICE): ThisMac {
  const secrets = mcpSecrets(vault);
  const cloudHas = (partition: string, ref: string) => store.connectors(partition).some((c) => c.credentialRef === ref && c.inCloud);
  return {
    device: () => device,
    holdsSecrets: async (server) => (await Promise.all(server.secretNames.map((name) => secrets.has(server.id, name)))).every(Boolean),
    forgetSecrets: async (serverId, names) => {
      for (const name of names) await secrets.delete(serverId, name);
    },
    keys: connectorKeys(vault),
    attachable: {
      keys: [attachableConnectorKeys(connectorKeys(vault), async (partition) => store.connectors(partition), cloudHas), attachableVendorKeys(vault, { quiet: async () => undefined, inCloud: async () => ({ keys: [], answered: true }), setHere: async () => undefined })],
      addresses: { prune: async () => undefined, copy: () => [], forget: () => undefined },
    },
  };
}

export async function harness(options: { identity?: HostIdentity; version?: string; deps?: Partial<SyncEngineDeps>; storeNow?: () => Date; mac?: boolean } = {}): Promise<Harness> {
  const server = await new FakeSyncServer().start();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-'));
  const clock = { now: NOW };
  server.now = () => clock.now;
  const store = new BuildStore(path.join(dir, 'index.sqlite'), { now: options.storeNow ?? (() => new Date(clock.now)) });
  const identity = new FakeIdentity(options.identity);
  const timers = new FakeTimers();
  const log = jest.fn();
  const online = { value: true };
  const vault = new MemoryVault();
  const client = new SyncClient({
    apiOrigin: server.url,
    token: () => identity.token(),
    userAgent: `GenflowlyDesktop/${options.version ?? '0.4.0'} runner/00000000-0000-4000-8000-000000000000`,
    timeoutMs: 5_000,
  });
  const engine = new SyncEngine({
    store,
    client,
    identity,
    isOnline: () => online.value,
    log,
    timers,
    now: () => clock.now,
    yieldTurn: async () => undefined,
    ...(options.mac && { mac: thisMac(vault, store) }),
    ...options.deps,
  });
  const statuses: SyncStatus[] = [];
  engine.onStatus((status) => statuses.push(status));
  return {
    server, store, identity, timers, engine, client, log, statuses, online, clock, vault,
    cleanup: () => {
      engine.stop();
      server.stop();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Waits until the engine is not syncing. */
export async function synced(h: Harness): Promise<void> {
  await settle();
  await waitFor(() => h.engine.status().phase !== 'syncing', 'the sync to finish');
}
