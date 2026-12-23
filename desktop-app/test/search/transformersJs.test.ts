import { fork } from 'child_process';
import fs from 'fs';
import path from 'path';
import { connectEmbeddingModel } from '../../src/search/embedClient';
import type { EmbedWorkerHandle, FromEmbedWorker, ToEmbedWorker } from '../../src/search/embedWorkerProtocol';
import { readInstalled } from '../../src/search/embedding/registry';
import { dot, EmbeddingModel } from '../../src/search/embedding/types';
import { embeddingModelContract } from './modelContract';

/**
 * The bundled model through the real embed worker in a child process, as the app runs it. Jest's
 * sandbox gives typed arrays a realm of their own, which ONNX Runtime's bindings reject, so the
 * runtime can't load in a test process itself. Skipped until `node scripts/models/fetch.mjs` has
 * put the model under resources/models and `npm run build` has made dist/, and on any Mac but
 * Apple silicon: onnxruntime-node's tarball has no darwin/x64 binding, so on an Intel runner the
 * worker could never load the model (the app ships for arm64 alone).
 */
const ROOT = path.join(__dirname, '..', '..');
const installed = readInstalled(path.join(ROOT, 'resources', 'models', 'granite-embedding-small-english-r2'), 'bundled');
const workerScript = path.join(ROOT, 'dist', 'search', 'embedWorker.js');
const notReady = process.arch !== 'arm64' ? `this Mac is ${process.arch}, and onnxruntime-node has a binding for darwin/arm64 only`
  : !installed ? 'the model is not under resources/models (node scripts/models/fetch.mjs)'
    : !fs.existsSync(workerScript) ? 'dist/search/embedWorker.js is not built (npm run build)' : null;
const ready = notReady === null;
const describeWithModel = ready ? describe : describe.skip;

/** The worker as a Node child with advanced serialization, so vectors cross as typed arrays. */
function spawnWorker(): EmbedWorkerHandle {
  const child = fork(workerScript, [], { serialization: 'advanced', stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  return {
    send: (message: ToEmbedWorker) => void child.send(message),
    onMessage: (listener) => void child.on('message', (message) => listener(message as FromEmbedWorker)),
    onExit: (listener) => void child.on('exit', (code) => listener(code)),
    kill: () => void child.kill(),
  };
}

const connect = () => connectEmbeddingModel(installed!, { spawn: spawnWorker, batchSize: 4 });

describeWithModel(ready ? 'granite in the embed worker (the model package and the build are present)' : `granite in the embed worker (skipped: ${notReady})`, () => {
  let model: EmbeddingModel | undefined;
  beforeAll(async () => {
    model = await connect();
  }, 120_000);
  afterAll(() => model?.close());

  it('loads from the folder only and gives 384-dimensional unit vectors', async () => {
    expect(model).toMatchObject({ id: 'granite-embedding-small-english-r2', dims: 384, maxTokens: 8192 });
    const [a, b, c] = await model!.embed([
      'Achy Breaky Heart is a country song written by Don Von Tress.',
      'Who made the song My achy breaky heart?',
      'Definition of summit: the highest point of a mountain.',
    ]);
    expect(a.length).toBe(384);
    expect(dot(a, a)).toBeCloseTo(1, 3);
    expect(dot(a, b)).toBeGreaterThan(0.8);
    expect(dot(a, b)).toBeGreaterThan(dot(a, c));
  }, 60_000);

  it('embeds a batch larger than its batch size in order', async () => {
    const texts = Array.from({ length: 9 }, (_, i) => `text number ${i} about ${i % 2 ? 'sqlite' : 'bread'}`);
    const vectors = await model!.embed(texts);
    expect(vectors).toHaveLength(9);
    const [single] = await model!.embed([texts[5]]);
    expect(dot(vectors[5], single)).toBeGreaterThan(0.99);
  }, 60_000);
});

if (ready) embeddingModelContract('granite in the embed worker', connect);
