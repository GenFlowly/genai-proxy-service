import type { EmbeddingModel, InstalledModel } from './embedding/types';
import { EmbedWorkerHandle, FromEmbedWorker, unpackVectors } from './embedWorkerProtocol';

export interface EmbedClientOptions {
  /** Starts the worker process: Electron's utilityProcess.fork of embedWorker.js, or Node's fork with advanced serialization. */
  spawn(): EmbedWorkerHandle;
  device?: 'cpu' | 'coreml';
  batchSize?: number;
  /** How long a load may take before the client gives up on the worker. */
  loadTimeoutMs?: number;
}

interface Pending {
  resolve(vectors: Float32Array[]): void;
  reject(error: Error): void;
}

/**
 * An embedding model as the main process sees it: the embed worker behind the EmbeddingModel
 * contract. Loading starts the worker and the model; embed calls queue until it is ready; close
 * ends the worker. A worker that exits fails what it was asked and the next load starts another.
 */
export async function connectEmbeddingModel(installed: InstalledModel, options: EmbedClientOptions): Promise<EmbeddingModel> {
  const worker = options.spawn();
  const pending = new Map<number, Pending>();
  let next = 1;
  let exited = false;
  const fail = (message: string) => {
    for (const request of pending.values()) request.reject(new Error(message));
    pending.clear();
  };
  const loaded = new Promise<Extract<FromEmbedWorker, { type: 'loaded' }>>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`The embedding model ${installed.id} did not load in ${options.loadTimeoutMs ?? 120_000} ms.`)), options.loadTimeoutMs ?? 120_000);
    timer.unref?.();
    worker.onMessage((message) => {
      if (message.type === 'loaded') {
        clearTimeout(timer);
        resolve(message);
      } else if (message.type === 'vectors') {
        const request = pending.get(message.id);
        pending.delete(message.id);
        request?.resolve(unpackVectors(message.data, message.dims));
      } else if (message.type === 'error') {
        if (message.id === null) {
          clearTimeout(timer);
          reject(new Error(message.message));
          fail(message.message);
        } else {
          const request = pending.get(message.id);
          pending.delete(message.id);
          request?.reject(new Error(message.message));
        }
      }
    });
    worker.onExit((code) => {
      exited = true;
      clearTimeout(timer);
      const message = `The embed worker exited (${code ?? 'signal'}).`;
      reject(new Error(message));
      fail(message);
    });
  });
  worker.send({ type: 'load', model: installed, device: options.device, batchSize: options.batchSize });
  let info: Extract<FromEmbedWorker, { type: 'loaded' }>;
  try {
    info = await loaded;
  } catch (error) {
    if (!exited) worker.kill();
    throw error;
  }
  return {
    id: info.id,
    dims: info.dims,
    maxTokens: info.maxTokens,
    documentPrefix: info.documentPrefix,
    queryPrefix: info.queryPrefix,
    embed(texts) {
      if (exited) return Promise.reject(new Error('The embed worker has exited.'));
      if (!texts.length) return Promise.resolve([]);
      return new Promise<Float32Array[]>((resolve, reject) => {
        const id = next++;
        pending.set(id, { resolve, reject });
        worker.send({ type: 'embed', id, texts });
      });
    },
    async close() {
      if (exited) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          worker.kill();
          resolve();
        }, 5_000);
        timer.unref?.();
        worker.onExit(() => {
          clearTimeout(timer);
          resolve();
        });
        worker.send({ type: 'close' });
      });
    },
  };
}
