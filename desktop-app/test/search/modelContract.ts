import { dot, EmbeddingModel } from '../../src/search/embedding/types';

/** What every embedding model must do, run against any model. */
export function embeddingModelContract(name: string, make: () => Promise<EmbeddingModel>) {
  describe(`${name} as an embedding model`, () => {
    let model: EmbeddingModel;
    beforeAll(async () => {
      model = await make();
    });
    // Null-safe: when the connection in beforeAll failed, there is no model to close, and the failure is the one to report.
    afterAll(() => model?.close());

    it('names itself and its shape', () => {
      expect(model.id).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
      expect(model.dims).toBeGreaterThan(0);
      expect(model.maxTokens).toBeGreaterThan(0);
      expect(typeof model.documentPrefix).toBe('string');
      expect(typeof model.queryPrefix).toBe('string');
    });

    it('gives one unit vector per text, in order, the same for the same text', async () => {
      const vectors = await model.embed(['the sqlite index over the turns', 'a recipe for bread', 'the sqlite index over the turns']);
      expect(vectors).toHaveLength(3);
      for (const vector of vectors) {
        expect(vector).toBeInstanceOf(Float32Array);
        expect(vector.length).toBe(model.dims);
        expect(dot(vector, vector)).toBeCloseTo(1, 3);
      }
      expect(Array.from(vectors[0])).toEqual(Array.from(vectors[2]));
      expect(dot(vectors[0], vectors[1])).toBeLessThan(dot(vectors[0], vectors[2]));
    });

    it('takes an empty list and an empty text', async () => {
      expect(await model.embed([])).toEqual([]);
      expect((await model.embed(['']))[0].length).toBe(model.dims);
    });
  });
}
