import type { HostIdentity } from '../facade/types';
import { accountEmbedding } from './search';

const user = (id: string) => ({ id, name: 'x' });

describe('the embedding switch of the account signed in', () => {
  let identity: HostIdentity;
  const search = {
    embeddingSetting: jest.fn(async () => ({ useAccountKey: false, hasKey: true })),
    setEmbeddingSetting: jest.fn(async (_account: string, useAccountKey: boolean) => ({ useAccountKey, hasKey: true })),
  };
  const setting = accountEmbedding(() => identity, search);

  beforeEach(() => jest.clearAllMocks());

  it('is asked for and set by the account of the session, as it is at the call', async () => {
    for (const id of ['cus_1', 'cus_2']) {
      identity = { mode: 'signedIn', user: user(id) };
      await setting.embeddingSetting();
      await setting.setEmbeddingSetting(true);
      expect(search.embeddingSetting).toHaveBeenLastCalledWith(id);
      expect(search.setEmbeddingSetting).toHaveBeenLastCalledWith(id, true);
    }
  });

  it.each<[string, HostIdentity]>([
    ['without a page of the app', { mode: 'none' }],
    ['on This Mac', { mode: 'local', user: { id: 'local', name: 'This Mac' } }],
  ])('has none %s', async (_name, none) => {
    identity = none;
    expect(await setting.embeddingSetting()).toBeNull();
    await expect(setting.setEmbeddingSetting(true)).rejects.toThrow('Not signed in.');
    expect(search.embeddingSetting).not.toHaveBeenCalled();
    expect(search.setEmbeddingSetting).not.toHaveBeenCalled();
  });
});
