import fs from 'fs';
import os from 'os';
import path from 'path';
import { ConnectorKeys, type OldKeysWaiting } from '../../src/connectors/keys';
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
