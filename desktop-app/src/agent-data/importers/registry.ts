import type { Vendor } from '../model';
import { createClaudeCodeImporter } from './claudeCode';
import type { Importer } from './types';

/** The importers by vendor. Cursor has none yet: it is listed, and said to be coming. */
export function importers(): Partial<Record<Vendor, Importer>> {
  const list = [createClaudeCodeImporter()];
  return Object.fromEntries(list.map((importer) => [importer.vendor, importer])) as Partial<Record<Vendor, Importer>>;
}

export function importerFor(vendor: Vendor): Importer | undefined {
  return importers()[vendor];
}
