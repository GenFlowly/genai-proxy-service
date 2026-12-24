import { ConnectorError } from '../../src/connectors/messages';
import { previewSpec } from '../../src/connectors/openapi';
import { CannedResponse, fakeFetch, lookup, SentRequest } from './fakeNetwork';
import { golden } from './golden';

interface Case {
  name: string;
  url: string;
  response: CannedResponse;
  expected?: Record<string, unknown>;
  proxyError?: Record<string, unknown>;
  request: SentRequest | null;
  detailVaries?: boolean;
}

const cases = golden<Case[]>('preview.json');

describe('previewSpec answers what the cloud answers', () => {
  it.each(cases.map((c) => [c.name, c] as const))('%s', async (_name, c) => {
    const { fetch, sent } = fakeFetch(c.response);
    if (c.proxyError) {
      const error = await previewSpec(c.url, { fetch, lookup }).catch((e) => e);
      expect(error).toBeInstanceOf(ConnectorError);
      expect((error as ConnectorError).body).toEqual(c.proxyError);
      expect(sent).toEqual([]);
      return;
    }
    const reply = JSON.parse(JSON.stringify(await previewSpec(c.url, { fetch, lookup })));
    if (c.detailVaries) {
      const { error, detail, ...rest } = c.expected!;
      expect(reply).toMatchObject(rest);
      expect(typeof reply.error).toBe(typeof error);
      expect(typeof reply.detail).toBe(typeof detail);
    } else {
      expect(reply).toEqual(c.expected);
    }
    expect(sent.at(-1) ?? null).toEqual(c.request);
  });
});
