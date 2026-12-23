import { runOperation } from '../../src/connectors/httpTool';
import { importOperations, previewSpec } from '../../src/connectors/openapi';
import { fakeFetch, lookup } from './fakeNetwork';

describe('a spec read, imported and called on the Mac', () => {
  it('imports the YAML petstore and calls one of its operations', async () => {
    const url = 'https://raw.githubusercontent.com/OAI/learn.openapis.org/main/examples/v3.0/petstore-expanded.yaml';
    const { fetch: specFetch } = fakeFetch({ status: 200, headers: { 'content-type': 'application/yaml' }, file: 'specs/petstore-expanded.yaml' });
    const { operations } = await previewSpec(url, { fetch: specFetch, lookup });
    const imported = importOperations(url, '', JSON.parse(JSON.stringify(operations)));
    expect(imported.rows.map((r) => r.name)).toEqual(['findpets', 'addpet', 'find_pet_by_id', 'deletepet']);
    const { fetch, sent } = fakeFetch({ status: 200, headers: { 'content-type': 'application/json' }, text: '{"id": 7, "name": "Rex"}' });
    const text = await runOperation(imported.rows[2], { id: 7 }, null, { fetch, lookup: async () => ['93.184.216.34'] });
    expect(sent[0].url).toBe('https://petstore.swagger.io/v2/pets/7');
    expect(text).toBe('{\n  "id": 7,\n  "name": "Rex"\n}');
  });
});
