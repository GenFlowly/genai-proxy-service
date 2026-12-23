import { ChunkIndex } from '../search/chunks';
import { indexAgentData } from '../search/indexer';
import { importerFor } from './importers/registry';
import type { ImportContext } from './importers/types';
import type { Vendor } from './model';
import { AgentDataStore } from './store';
import type { FromWorker, ToWorker, WorkerPort } from './workerProtocol';

/**
 * One import, in a process of its own, so the app stays responsive and a crash in a vendor's
 * files ends only this import. It opens the store itself; the index is SQLite in WAL mode, so
 * several workers write to it in turn.
 */
export async function runWorker(port: WorkerPort, exit: (code: number) => void = (code) => process.exit(code)): Promise<void> {
  let cancelled = false;
  let started = false;
  port.onMessage((message) => {
    if (message.type === 'cancel') cancelled = true;
    if (message.type !== 'start' || started) return;
    started = true;
    void (async () => {
      const importer = importerFor(message.vendor);
      if (!importer) {
        port.send({ type: 'failed', message: `No importer for ${message.vendor}.` });
        exit(2);
        return;
      }
      let store: AgentDataStore | null = null;
      try {
        store = new AgentDataStore(message.storeRoot);
        const context: ImportContext = {
          store,
          homes: message.homes,
          progress: (progress) => port.send({ type: 'progress', progress: { vendor: message.vendor, phase: '', done: 0, total: 0, bytes: 0, ...progress } }),
          cancelled: () => cancelled,
          log: (event, fields) => port.send({ type: 'log', event, fields }),
          now: () => new Date(),
        };
        const summary = await importer.run(context);
        if (!cancelled) await indexForSearch(store, message.vendor, port, () => cancelled);
        port.send({ type: 'done', summary });
        exit(0);
      } catch (error) {
        port.send({ type: 'failed', message: (error as Error).message || String(error) });
        exit(1);
      } finally {
        store?.close();
      }
    })();
  });
}

/**
 * Brings the search index up to date with what the import wrote (UA-467), in this worker so the
 * app stays responsive. Its failure is logged, never the import's.
 */
async function indexForSearch(store: AgentDataStore, vendor: Vendor, port: WorkerPort, cancelled: () => boolean): Promise<void> {
  const index = new ChunkIndex(store.paths.indexFile);
  try {
    const indexed = await indexAgentData(store, index, {
      cancelled,
      progress: (progress) => port.send({ type: 'progress', progress: { vendor, phase: progress.phase, done: progress.done, total: progress.total, bytes: 0 } }),
    });
    port.send({ type: 'log', event: 'search index updated', fields: { conversations: indexed.conversations, turns: indexed.turns, notes: indexed.notes, chunks: indexed.chunks, removed: indexed.removed, cancelled: indexed.cancelled } });
  } catch (error) {
    port.send({ type: 'log', event: 'search index failed', fields: { message: (error as Error).message || String(error) } });
  } finally {
    index.close();
  }
}

/** The port of this process: Electron's parentPort in a utility process, process.send in a Node child. */
export function processPort(): WorkerPort {
  const parentPort = (process as unknown as { parentPort?: { on(event: 'message', listener: (event: { data: ToWorker }) => void): void; postMessage(message: FromWorker): void } }).parentPort;
  if (parentPort) {
    return {
      send: (message) => parentPort.postMessage(message),
      onMessage: (listener) => parentPort.on('message', (event) => listener(event.data)),
    };
  }
  return {
    send: (message) => process.send?.(message),
    onMessage: (listener) => process.on('message', (message) => listener(message as ToWorker)),
  };
}

if (require.main === module || (process as unknown as { parentPort?: unknown }).parentPort) {
  void runWorker(processPort());
}
