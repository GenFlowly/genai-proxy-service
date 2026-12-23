// From the pure module, not transformersJs: importing that loads onnxruntime-node's native binding,
// which the tarball has for darwin/arm64 only, so the suite would fail on an Intel runner.
import { poolOutputs } from '../../src/search/embedding/pooling';

describe('pooling a model\'s outputs', () => {
  const tensor = (dims: number[], data: number[]) => ({ dims, data: Float32Array.from(data), normalize: () => tensor(dims, data), tolist: () => [] });
  const mask = tensor([2, 2], [1, 1, 1, 0]);

  it('takes the export\'s own sentence embedding when it has one', () => {
    const out = poolOutputs({ sentence_embedding: tensor([2, 2], [3, 4, 0, 2]) }, mask, 'cls');
    expect(out.map((v) => Array.from(v))).toEqual([[0.6000000238418579, 0.800000011920929], [0, 1]]);
  });

  it('pools the first token or the mean of the unmasked tokens otherwise', () => {
    const hidden = { last_hidden_state: tensor([2, 2, 2], [1, 0, 0, 1, 0, 2, 9, 9]) };
    expect(poolOutputs(hidden, mask, 'cls').map((v) => Array.from(v))).toEqual([[1, 0], [0, 1]]);
    const mean = poolOutputs(hidden, mask, 'mean');
    expect(Array.from(mean[0]).map((x) => Math.round(x * 1000) / 1000)).toEqual([0.707, 0.707]);
    expect(Array.from(mean[1])).toEqual([0, 1]);
    expect(() => poolOutputs({ other: hidden.last_hidden_state }, mask, 'cls')).toThrow(/gives none/);
    const padded = { last_hidden_state: tensor([2, 3, 2], [0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 0, 0]) };
    const sides = tensor([2, 3], [0, 1, 1, 1, 0, 0]);
    expect(poolOutputs(padded, sides, 'last').map((v) => Array.from(v))).toEqual([[0, 1], [0, 1]]);
  });
});
