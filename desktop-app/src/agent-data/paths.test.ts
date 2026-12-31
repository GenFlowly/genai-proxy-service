import { vendorHomes } from './paths';

describe("the vendors' folders", () => {
  it("put Claude Code's .claude.json inside CLAUDE_CONFIG_DIR when that is set, as Claude Code reads it (UA-991)", () => {
    expect(vendorHomes({}, '/h')).toMatchObject({ claudeCode: '/h/.claude', claudeJson: '/h/.claude.json' });
    expect(vendorHomes({ CLAUDE_CONFIG_DIR: '/moved' }, '/h')).toMatchObject({ claudeCode: '/moved', claudeJson: '/moved/.claude.json' });
    expect(vendorHomes({ CLAUDE_CONFIG_DIR: '/moved' }, '/h', '/fake')).toMatchObject({ claudeCode: '/fake/.claude', claudeJson: '/fake/.claude.json' });
  });
});
