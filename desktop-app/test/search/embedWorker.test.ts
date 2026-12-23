import { connectEmbeddingModel } from '../../src/search/embedClient';
import { runEmbedWorker } from '../../src/search/embedWorker';
import { EmbedWorkerHandle, EmbedWorkerPort, FromEmbedWorker, packVectors, ToEmbedWorker, unpackVectors } from '../../src/search/embedWorkerProtocol';
import { fakeModel } from '../../src/search/embedding/fakeModel';
import type { InstalledModel } from '../../src/search/embedding/types';
import { dot } from '../../src/search/embedding/types';

const installed: InstalledModel = { id: 'fake-hash-64', dims: 64, maxTokens: 512, documentPrefix: '', queryPrefix: '', pooling: 'cls', dir: '', origin: 'builtin', variant: 'builtin', license: null, sizeBytes: 0 };

/** Both ends of a worker in one process: the handle the client holds and the port the worker runs on. */
function inProcessWorker(options: { exit?: (code: number) => void; json?: boolean } = {}) {
  let toWorker: ((m: ToWorker) => void) | null = null;
  const fromWorker: ((m: FromEmbedWorker) => void)[] = [];
  const exits: ((code: number | null) => void)[] = [];
  type ToWorker = ToEmbedWorker;
  const port: EmbedWorkerPort = {
    send: (message) => {
      const delivered = options.json ? (JSON.parse(JSON.stringify(message)) as FromEmbedWorker) : message;
      for (const listener of fromWorker) listener(delivered);
    },
    onMessage: (listener) => {
      toWorker = listener;
    },
  };
  const handle: EmbedWorkerHandle = {
    send: (message) => setImmediate(() => toWorker?.(message)),
    onMessage: (listener) => fromWorker.push(listener),
    onExit: (listener) => exits.push(listener),
    kill: () => exits.forEach((listener) => listener(null)),
  };
  const exit = (code: number) => {
    options.exit?.(code);
    exits.forEach((listener) => listener(code));
  };
  return { port, handle, exit };
}

describe('the embed worker and its client', () => {
  it('loads the model it is asked for, embeds in order, and closes', async () => {
    const loaded: string[] = [];
    const { port, handle, exit } = inProcessWorker();
    const exits: number[] = [];
    await runEmbedWorker(port, async (model) => {
      loaded.push(model.id);
      return fakeModel(model.dims, model.id);
    }, (code) => {
      exits.push(code);
      exit(code);
    });
    const model = await connectEmbeddingModel(installed, { spawn: () => handle });
    expect(loaded).toEqual(['fake-hash-64']);
    expect(model).toMatchObject({ id: 'fake-hash-64', dims: 64, maxTokens: 512 });
    const [a, b] = await Promise.all([model.embed(['first text']), model.embed(['second text', 'third'])]);
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(2);
    const direct = await fakeModel(64).embed(['first text']);
    expect(Array.from(a[0])).toEqual(Array.from(direct[0]));
    expect(await model.embed([])).toEqual([]);
    await model.close();
    expect(exits).toEqual([0]);
    await expect(model.embed(['x'])).rejects.toThrow(/exited/);
  });

  it('reports a model that fails to load, and a request that fails, without taking the worker down', async () => {
    const { port, handle, exit } = inProcessWorker();
    await runEmbedWorker(port, async () => {
      throw new Error('no such file');
    }, exit);
    await expect(connectEmbeddingModel(installed, { spawn: () => handle })).rejects.toThrow('no such file');

    const broken = inProcessWorker();
    await runEmbedWorker(broken.port, async (model) => {
      const fake = fakeModel(model.dims, model.id);
      return { ...fake, embed: async (texts) => (texts[0] === 'bad' ? Promise.reject(new Error('bad text')) : fake.embed(texts)) };
    }, broken.exit);
    const model = await connectEmbeddingModel(installed, { spawn: () => broken.handle });
    await expect(model.embed(['bad'])).rejects.toThrow('bad text');
    expect(await model.embed(['good'])).toHaveLength(1);
    await model.close();
  });

  it('answers an embed before any load with an error, and survives vectors turned to JSON on the way', async () => {
    const { port, handle, exit } = inProcessWorker({ json: true });
    await runEmbedWorker(port, async (model) => fakeModel(model.dims, model.id), exit);
    const model = await connectEmbeddingModel(installed, { spawn: () => handle });
    const [vector] = await model.embed(['json transport']);
    expect(vector).toBeInstanceOf(Float32Array);
    expect(dot(vector, vector)).toBeCloseTo(1, 3);
    await model.close();

    const bare = inProcessWorker();
    const errors: FromEmbedWorker[] = [];
    bare.handle.onMessage((m) => errors.push(m));
    await runEmbedWorker(bare.port, async (m) => fakeModel(m.dims, m.id), bare.exit);
    bare.handle.send({ type: 'embed', id: 7, texts: ['x'] });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(errors).toEqual([{ type: 'error', id: 7, message: 'No model is loaded.' }]);
  });

  it('fails what is pending when the worker exits', async () => {
    const { port, handle, exit } = inProcessWorker();
    await runEmbedWorker(port, async (model) => ({ ...fakeModel(model.dims, model.id), embed: () => new Promise(() => {}) }), exit);
    const model = await connectEmbeddingModel(installed, { spawn: () => handle });
    const request = model.embed(['never answered']);
    handle.kill();
    await expect(request).rejects.toThrow(/exited/);
  });

  it('packs rows into one array and back, from a typed array or an object of indexes', () => {
    const packed = packVectors([new Float32Array([1, 2]), new Float32Array([3, 4])], 2);
    expect(Array.from(packed)).toEqual([1, 2, 3, 4]);
    expect(unpackVectors(packed, 2).map((v) => Array.from(v))).toEqual([[1, 2], [3, 4]]);
    expect(unpackVectors({ 0: 1, 1: 2, 2: 3, 3: 4 }, 2).map((v) => Array.from(v))).toEqual([[1, 2], [3, 4]]);
    expect(unpackVectors([1, 2, 3, 4], 2)).toHaveLength(2);
  });
});
