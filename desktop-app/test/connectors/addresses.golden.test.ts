import fs from 'fs';
import path from 'path';
import { DENIED_NETWORKS, INTERNAL_SUFFIXES, isInternalName, isPublicAddress } from '../../src/connectors/safeClient';
import { golden } from './golden';

const ENGINE = fs.readFileSync(path.resolve(__dirname, '../../../genai-engine/engine/graph_tools/providers/safe_client.py'), 'utf8');

/** The strings of a tuple the engine writes out between `opening` and `closing`; anything else in it (a name, a call) fails rather than being passed over. */
function engineStrings(opening: string, closing: string): string[] {
  const start = ENGINE.indexOf(`\n${opening}\n`);
  expect(start).toBeGreaterThanOrEqual(0);
  const from = start + opening.length + 2;
  const end = ENGINE.indexOf(`\n${closing}\n`, from - 1);
  expect(end).toBeGreaterThan(from);
  const body = ENGINE.slice(from, end).replace(/#.*$/gm, '');
  expect(body.replace(/"[^"\n]+"/g, '').replace(/[\s,]/g, '')).toBe('');
  return [...body.matchAll(/"([^"\n]+)"/g)].map((m) => m[1]);
}

describe("the Mac's lists are the engine's (safe_client.py)", () => {
  it('refuses the same networks', () => {
    const engine = engineStrings('_DENIED_NETWORKS = tuple(ipaddress.ip_network(block) for block in (', '))');
    expect(engine.length).toBeGreaterThan(30);
    expect([...DENIED_NETWORKS].sort()).toEqual([...engine].sort());
  });

  it('refuses the same internal names', () => {
    const engine = engineStrings('_INTERNAL_SUFFIXES = (', ')');
    expect(engine.length).toBeGreaterThan(5);
    expect([...INTERNAL_SUFFIXES].sort()).toEqual([...engine].sort());
  });
});

describe('isPublicAddress decides as the engine does', () => {
  const cases = golden<{ address: string; public: boolean }[]>('addresses.json');

  it('has both decisions in the fixture', () => {
    expect(cases.filter((c) => c.public).length).toBeGreaterThan(50);
    expect(cases.filter((c) => !c.public).length).toBeGreaterThan(200);
  });

  it.each(cases.map((c) => [c.public ? 'allows' : 'refuses', c.address, c.public] as const))('%s %j', (_verb, address, allowed) => {
    expect(isPublicAddress(address)).toBe(allowed);
  });
});

describe('isInternalName decides as the engine does', () => {
  const cases = golden<{ name: string; internal: boolean }[]>('names.json');

  it.each(cases.map((c) => [c.name, c.internal] as const))('%j: %s', (name, internal) => {
    expect(isInternalName(name)).toBe(internal);
  });
});
