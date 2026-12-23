import { AdapterRegistry, CHECK_TTL_MS } from './registry';
import { Adapter, CheckResult } from './types';

function fake(id: string, result: CheckResult | Error): Adapter & { check: jest.Mock } {
  return {
    id,
    name: id,
    args: () => [],
    start: async () => { throw new Error('not here'); },
    check: jest.fn(async () => { if (result instanceof Error) throw result; return result; }),
  };
}

describe('AdapterRegistry', () => {
  it('tells the server what each adapter found, without the problem text', async () => {
    const registry = new AdapterRegistry([
      fake('claude-code', { installed: true, version: '2.1.309', signedIn: true }),
      fake('codex', { installed: false, problem: { code: 'CODING_AGENT_CLI_MISSING', params: {}, message: 'Install it.' } }),
    ]);
    expect(await registry.infos()).toEqual([
      { id: 'claude-code', installed: true, version: '2.1.309', signedIn: true },
      { id: 'codex', installed: false },
    ]);
  });

  it('checks again only after 5 minutes, or when asked for a fresh one', async () => {
    let now = 0;
    const claude = fake('claude-code', { installed: true, version: '2.1.309', signedIn: true });
    const registry = new AdapterRegistry([claude], () => now);
    await registry.infos();
    now = CHECK_TTL_MS - 1;
    await registry.infos();
    expect(claude.check).toHaveBeenCalledTimes(1);
    now = CHECK_TTL_MS;
    await registry.infos();
    await registry.check('claude-code', true);
    expect(claude.check).toHaveBeenCalledTimes(3);
  });

  it('a check that throws counts as not installed; an unknown adapter is not installed', async () => {
    const registry = new AdapterRegistry([fake('claude-code', new Error('boom'))]);
    expect(await registry.check('claude-code')).toEqual({ installed: false });
    expect(await registry.check('nope')).toEqual({ installed: false });
    expect(registry.get('claude-code')?.id).toBe('claude-code');
  });

  it("gives each installed CLI's list of models with the CLI's version, and leaves out the rest (UA-561)", async () => {
    const list = { models: [{ id: 'claude-fable-5-2', name: 'Fable 5.2', family: 'Fable' }] };
    const claude = { ...fake('claude-code', { installed: true, version: '2.1.309', signedIn: true }), models: jest.fn(async () => list) };
    const codex = { ...fake('codex', { installed: false }), models: jest.fn(async () => list) };
    const opencode = { ...fake('opencode', { installed: true }), models: jest.fn(async () => { throw new Error('no'); }) };
    const registry = new AdapterRegistry([claude, codex, opencode, fake('other', { installed: true })]);
    expect(await registry.models()).toEqual({ 'claude-code': list });
    expect(claude.models).toHaveBeenCalledWith('2.1.309');
    expect(codex.models).not.toHaveBeenCalled();
  });
});
