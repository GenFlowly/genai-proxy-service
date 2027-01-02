import { golden } from './golden';

const dns = golden<Record<string, string[]>[]>('dns.json')[0];

/** The fixtures' DNS: the same table the Python resolver was given. */
export async function lookup(host: string): Promise<string[]> {
  if (!Object.hasOwn(dns, host)) throw new Error('ENOTFOUND');
  return dns[host];
}
