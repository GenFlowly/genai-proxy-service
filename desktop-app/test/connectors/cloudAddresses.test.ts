import fs from 'fs';
import path from 'path';
import { keyAddress, refusedAddress, storeForAddresses } from '../../src/connectors/cloudAddresses';

const KEY = { keyId: 'k', algorithm: 'RSAES_OAEP_SHA_256', publicKey: 'x' };
const NOWHERE = (address: string) => ({ code: 'KEY_ADDRESS_INVALID', params: { address } });

describe('the addresses a key goes up with (UA-810)', () => {
  it('reads a URL as the engine and the proxy do', () => {
    const { addresses } = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../genai-engine/tests/fixtures/key_addresses.json'), 'utf8')) as { addresses: { url: string; address: string | null }[] };
    expect(addresses.length).toBeGreaterThan(20);
    expect(addresses.map(({ url }) => ({ url, address: keyAddress(url) }))).toEqual(addresses);
  });

  const stored = async (origins: string[], unreachable: string[], takesAddresses = true) => {
    const sent: (string[] | undefined)[] = [];
    const reply = await storeForAddresses({ ...KEY, takesAddresses }, origins, async (addresses) => {
      sent.push(addresses);
      const bad = addresses?.find((address) => unreachable.includes(address));
      return bad ? NOWHERE(bad) : 'kept';
    }, refusedAddress);
    return { reply, sent };
  };

  it('are those it may go to here, without any the cloud can\'t reach', async () => {
    expect(await stored(['https://a.example.com', 'http://127.0.0.1:9000', 'https://a.example.com:443', 'https://nas.example.com', 'https://b.example.com:8443'], ['https://nas.example.com']))
      .toEqual({ reply: 'kept', sent: [['https://a.example.com', 'https://nas.example.com', 'https://b.example.com:8443'], ['https://a.example.com', 'https://b.example.com:8443']] });
  });

  it('with none left the key stays on this Mac', async () => {
    expect(await stored(['http://127.0.0.1:9000'], [])).toEqual({ reply: null, sent: [] });
    expect(await stored(['https://nas.example.com'], ['https://nas.example.com'])).toEqual({ reply: null, sent: [['https://nas.example.com']] });
  });

  it('are not sent to a cloud that takes none', async () => {
    expect(await stored(['https://a.example.com'], [], false)).toEqual({ reply: 'kept', sent: [undefined] });
    // One nobody named an address for goes as it is: the cloud says whether it takes such a key.
    expect(await stored([], [])).toEqual({ reply: 'kept', sent: [undefined] });
  });

  it('any other refusal is the answer, and one about an address that wasn\'t sent too', async () => {
    expect([refusedAddress({ code: 'KEY_SEALED_INVALID', params: { address: 'x' } }), refusedAddress(NOWHERE('x')), refusedAddress(null), refusedAddress('x')]).toEqual([null, 'x', null, null]);
    const other = NOWHERE('21');
    expect(await storeForAddresses({ ...KEY, takesAddresses: true }, ['https://a.example.com'], async () => other, refusedAddress)).toBe(other);
  });
});
