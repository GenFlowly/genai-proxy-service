import type { EmbeddingModel, InstalledModel } from './embedding/types';
import { EmbedWorkerPort, FromEmbedWorker, packVectors, ToEmbedWorker } from './embedWorkerProtocol';

export type ModelLoader = (model: InstalledModel, options: { device?: 'cpu' | 'coreml'; batchSize?: number }) => Promise<EmbeddingModel>;

/** Loads the runtime only when a model is asked for, so the worker starts in no time. */
const loadWithTransformersJs: ModelLoader = async (model, options) => {
  const { loadTransformersJsModel } = await import('./embedding/transformersJs');
  return loadTransformersJsModel(model, options);
};

/**
 * The embed worker: one process holding one loaded model, answering embed requests in order. The
 * main process never loads the runtime; it talks to this worker through the embed client. A
 * request that fails answers with its error and leaves the worker running.
 */
export async function runEmbedWorker(port: EmbedWorkerPort, loader: ModelLoader = loadWithTransformersJs, exit: (code: number) => void = (code) => process.exit(code)): Promise<void> {
  let model: EmbeddingModel | null = null;
  let loading: Promise<void> | null = null;
  let queue: Promise<void> = Promise.resolve();
  port.onMessage((message: ToEmbedWorker) => {
    if (message.type === 'load') {
      const started = performance.now();
      loading = loader(message.model, { device: message.device, batchSize: message.batchSize }).then((loaded) => {
        model = loaded;
        port.send({ type: 'loaded', id: loaded.id, dims: loaded.dims, maxTokens: loaded.maxTokens, documentPrefix: loaded.documentPrefix, queryPrefix: loaded.queryPrefix, loadMs: Math.round(performance.now() - started) });
      }, (error: Error) => {
        port.send({ type: 'error', id: null, message: error.message || String(error) });
        exit(1);
      });
    } else if (message.type === 'embed') {
      queue = queue.then(async () => {
        await loading;
        if (!model) {
          port.send({ type: 'error', id: message.id, message: 'No model is loaded.' });
          return;
        }
        try {
          const vectors = await model.embed(message.texts);
          port.send({ type: 'vectors', id: message.id, dims: model.dims, data: packVectors(vectors, model.dims) });
        } catch (error) {
          port.send({ type: 'error', id: message.id, message: (error as Error).message || String(error) });
        }
      });
    } else if (message.type === 'close') {
      queue = queue.then(async () => {
        await model?.close();
        model = null;
        port.send({ type: 'closed' });
        exit(0);
      });
    }
  });
}

/** The port of this process: Electron's parentPort in a utility process, process.send in a Node child. */
export function processPort(): EmbedWorkerPort {
  const parentPort = (process as unknown as { parentPort?: { on(event: 'message', listener: (event: { data: ToEmbedWorker }) => void): void; postMessage(message: FromEmbedWorker): void } }).parentPort;
  if (parentPort) {
    return {
      send: (message) => parentPort.postMessage(message),
      onMessage: (listener) => parentPort.on('message', (event) => listener(event.data)),
    };
  }
  return {
    send: (message) => process.send?.(message),
    onMessage: (listener) => process.on('message', (message) => listener(message as ToEmbedWorker)),
  };
}

if (require.main === module || (process as unknown as { parentPort?: unknown }).parentPort) {
  void runEmbedWorker(processPort());
}
