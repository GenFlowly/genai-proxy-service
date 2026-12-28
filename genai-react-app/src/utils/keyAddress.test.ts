import fs from 'fs'
import path from 'path'
import { keyAddress, shownAddress } from './keyAddress'

const CASES = path.resolve(__dirname, '../../../genai-engine/tests/fixtures/key_addresses.json')

test('reads a URL as the engine and the proxy do, so a key is saved for the address its requests go to', () => {
    const { addresses } = JSON.parse(fs.readFileSync(CASES, 'utf8')) as { addresses: { url: string; address: string | null }[] }
    expect(addresses.length).toBeGreaterThan(20)
    expect(addresses.map(({ url }) => ({ url, address: keyAddress(url) }))).toEqual(addresses)
})

test('shows an address without its scheme', () => {
    expect(shownAddress('https://crm.example.com:8443')).toBe('crm.example.com:8443')
})
