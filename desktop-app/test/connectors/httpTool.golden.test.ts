import { checkOperation, OperationRow, runOperation } from '../../src/connectors/httpTool';
import { CannedResponse, fakeFetch, lookup, SentRequest } from './fakeNetwork';
import { golden } from './golden';

interface Case {
  name: string;
  row: OperationRow;
  args: string;
  credentials: Record<string, string> | null;
  response: CannedResponse;
  dropped?: string;
  result?: string;
  request?: SentRequest | null;
}

const cases = golden<Case[]>('http.json');

describe('runOperation answers the model as the cloud HttpTool does', () => {
  it.each(cases.map((c) => [c.name, c] as const))('%s', async (_name, c) => {
    const { fetch, sent } = fakeFetch(c.response);
    if (c.dropped) {
      expect(() => checkOperation(c.row)).toThrow();
      await expect(runOperation(c.row, JSON.parse(c.args), c.credentials, { fetch, lookup })).rejects.toThrow();
      expect(sent).toEqual([]);
      return;
    }
    expect(checkOperation(c.row).name).toBe(c.row.name);
    const result = await runOperation(c.row, JSON.parse(c.args), c.credentials, { fetch, lookup });
    expect(result).toBe(c.result);
    expect(sent.at(-1) ?? null).toEqual(c.request);
  });
});
