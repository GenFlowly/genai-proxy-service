import fs from 'fs';
import os from 'os';
import path from 'path';
import { ChunkIndex } from '../../src/search/chunks';
import { fakeModel } from '../../src/search/embedding/fakeModel';
import { ACTIVE_MODEL_KEY, ModelRegistry, readInstalled } from '../../src/search/embedding/registry';
import { blobToVector, dot, normalize, vectorToBlob } from '../../src/search/embedding/types';
import { embeddingModelContract } from './modelContract';

embeddingModelContract('the fake model', async () => fakeModel());

describe('the fake model', () => {
  it('puts texts that share words closer than texts that do not', async () => {
    const model = fakeModel();
    const [a, b, c] = await model.embed(['fix the sqlite index', 'the sqlite index is fixed', 'bake sourdough bread']);
    expect(dot(a, b)).toBeGreaterThan(dot(a, c));
  });
});

describe('vectors as blobs', () => {
  it('round-trips through a blob and normalises', () => {
    const vector = normalize(new Float32Array([3, 4]));
    expect(Array.from(vector)).toEqual([0.6000000238418579, 0.800000011920929]);
    expect(Array.from(blobToVector(vectorToBlob(vector)))).toEqual(Array.from(vector));
    expect(Array.from(normalize(new Float32Array([0, 0])))).toEqual([0, 0]);
  });
});

describe('the model registry', () => {
  let dir: string;
  let index: ChunkIndex;
  const manifest = (id: string, extra: Record<string, unknown> = {}) => ({
    id, dims: 4, maxTokens: 512, license: 'Apache-2.0', variants: { int8: 'onnx/model_quantized.onnx', fp32: 'onnx/model.onnx' },
    files: [{ path: 'tokenizer.json', size: 2, sha256: 'x' }, { path: 'onnx/model_quantized.onnx', size: 3, sha256: 'y' }, { path: 'onnx/model.onnx', size: 99, sha256: 'z' }], ...extra,
  });
  const lay = (base: string, id: string, extra: Record<string, unknown> = {}, files: Record<string, string> = { 'tokenizer.json': 'ab', 'onnx/model_quantized.onnx': 'abc' }) => {
    const folder = path.join(base, id);
    fs.mkdirSync(path.join(folder, 'onnx'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'manifest.json'), JSON.stringify(manifest(id, extra)));
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(folder, name), content);
    return folder;
  };
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-'));
    index = new ChunkIndex(':memory:');
  });
  afterEach(() => {
    index.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reads a model folder from its manifest, choosing the preferred variant whose files are all there', () => {
    const folder = lay(path.join(dir, 'bundled'), 'granite-test', { pooling: 'cls', queryPrefix: 'query: ' });
    expect(readInstalled(folder, 'bundled')).toEqual({ id: 'granite-test', dims: 4, maxTokens: 512, documentPrefix: '', queryPrefix: 'query: ', pooling: 'cls', dir: folder, origin: 'bundled', variant: 'int8', license: 'Apache-2.0', sizeBytes: 5 });
    expect(readInstalled(folder, 'bundled', 'fp32')).toBeNull();
    fs.writeFileSync(path.join(folder, 'onnx', 'model_quantized.onnx'), 'wrong size');
    expect(readInstalled(folder, 'bundled')).toBeNull();
    expect(readInstalled(path.join(dir, 'nowhere'), 'bundled')).toBeNull();
    fs.writeFileSync(path.join(folder, 'manifest.json'), '{"id": "../evil", "dims": 4, "variants": {}, "files": []}');
    expect(readInstalled(folder, 'bundled')).toBeNull();
  });

  it('lists bundled, downloaded and built-in models, with the first bundled one active until another is chosen', () => {
    lay(path.join(dir, 'bundled'), 'b-model');
    lay(path.join(dir, 'downloaded'), 'd-model');
    fs.mkdirSync(path.join(dir, 'downloaded', 'junk'));
    const fake = fakeModel(8);
    const registry = new ModelRegistry(index, { bundledDir: path.join(dir, 'bundled'), downloadedDir: path.join(dir, 'downloaded'), builtin: [fake] });
    expect(registry.installed().map((m) => [m.id, m.origin])).toEqual([['b-model', 'bundled'], ['d-model', 'downloaded'], [fake.id, 'builtin']]);
    expect(registry.active()?.id).toBe('b-model');
    expect(registry.setActive('d-model').origin).toBe('downloaded');
    expect(index.setting(ACTIVE_MODEL_KEY)).toBe('d-model');
    expect(registry.active()?.id).toBe('d-model');
    expect(() => registry.setActive('none')).toThrow(/not installed|No embedding model/);
    expect(registry.builtin(fake.id)).toBe(fake);
    expect(registry.builtin('b-model')).toBeNull();
    expect(registry.find('junk')).toBeNull();
  });

  it('has no active model when nothing is installed, and falls back when the chosen one is gone', () => {
    const registry = new ModelRegistry(index, { bundledDir: path.join(dir, 'missing') });
    expect(registry.installed()).toEqual([]);
    expect(registry.active()).toBeNull();
    index.setSetting(ACTIVE_MODEL_KEY, 'gone');
    const fake = fakeModel(8);
    expect(new ModelRegistry(index, { builtin: [fake] }).active()?.id).toBe(fake.id);
  });
});
