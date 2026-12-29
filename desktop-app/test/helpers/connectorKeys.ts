import fs from 'fs';
import os from 'os';
import path from 'path';
import { type ChangedHere, ConnectorKeys, type OldKeysWaiting } from '../../src/connectors/keys';
import type { Secrets } from '../../src/runner/secrets';

const kept = new WeakMap<Secrets, ConnectorKeys>();

/** The connector keys of a vault, with their addresses in a throwaway file: the same ones for the same vault. */
export function connectorKeys(vault: Secrets, old?: OldKeysWaiting): ConnectorKeys {
  const known = kept.get(vault);
  if (known) return known;
  const keys = new ConnectorKeys({ vault, old, addresses: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'key-addresses-')), 'addresses.json') });
  kept.set(vault, keys);
  return keys;
}

/** One partition's key kept as another's too, in the place of what that one has. */
export async function copyKey(keys: ConnectorKeys, from: string, to: string, credentialRef: string, how: ChangedHere = 'typed'): Promise<boolean> {
  return keys.copy(from, to, credentialRef, (await keys.text(from, credentialRef))!, await keys.text(to, credentialRef), how);
}
