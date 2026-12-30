import fs from 'fs';
import path from 'path';
import { cloudRoutes } from '../../src/engine/cloud';
import { EXIT_CODES } from '../../src/engine/contract';
import { sidecarProfile } from '../../src/engine/sandbox';
import { SIGN_IN_FOLDER_ENV } from '../../src/adapters/commandRules';

/**
 * What the engine's own suite (genai-engine/hosts/mac/tests) tests against in place of the app:
 * the profile the sidecar runs under, with a name where each of its folders goes, the exit
 * codes it reads, and the calls it sends on to our API. UPDATE_SIDECAR_FIXTURES=1 writes them again.
 */
const FIXTURES = path.join(__dirname, '..', '..', '..', 'genai-engine', 'hosts', 'mac', 'tests', 'fixtures');
const UPDATE = process.env.UPDATE_SIDECAR_FIXTURES === '1';

function held(name: string, now: string): string {
  const file = path.join(FIXTURES, name);
  if (UPDATE) fs.writeFileSync(file, now);
  return fs.readFileSync(file, 'utf8');
}

describe("what the engine's own tests take for the app's", () => {
  const moved = SIGN_IN_FOLDER_ENV.map((name) => [name, process.env[name]] as const);
  beforeAll(() => moved.forEach(([name]) => delete process.env[name]));
  afterAll(() => moved.forEach(([name, value]) => { if (value !== undefined) process.env[name] = value; }));

  it('the Seatbelt profile (sidecar.sb)', () => {
    const profile = sidecarProfile({ home: '/__HOME__', engineRoot: '/__ENGINE__', dataDir: '/__DATA__', modelsDirs: ['/__MODELS__'], socketDir: '/__SOCKETS__' });
    expect(held('sidecar.sb', profile)).toBe(profile);
  });

  it('the exit codes (exit_codes.json)', () => {
    const codes = `${JSON.stringify(EXIT_CODES, null, 2)}\n`;
    expect(held('exit_codes.json', codes)).toBe(codes);
  });

  it('the calls to our API (cloud_routes.json)', () => {
    const routes = `${JSON.stringify(cloudRoutes('{device}').map((r) => `${r.method} ${r.path}`), null, 2)}\n`;
    expect(held('cloud_routes.json', routes)).toBe(routes);
  });
});
