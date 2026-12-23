import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { blocksOf, FrozenPart, frozenOf, InstructionBlock, partAsText, renderBlocks, trimSegment } from '../../src/facade/instructionRenderer';
import cases from './fixtures/render/cases.json';

/** A case of the proxy's exported fixtures (InstructionBlocksTest's Fixture). */
interface RenderCase {
  name: string;
  blocks: unknown[];
  parts: Record<string, { latest: number; versions: Record<string, string> }>;
  unreadable: string[];
  frozen: Record<string, FrozenPart>;
  expected: string;
}

describe('the block renderer, byte-equal with the proxy (UA-545)', () => {
  it.each((cases as RenderCase[]).map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const blocks = blocksOf(c.blocks)!;
    expect(blocks).not.toBeNull();
    const rendered = renderBlocks(blocks, frozenOf(c.frozen), (block) => {
      if (c.unreadable.includes(block.partId)) return null;
      const part = c.parts[block.partId];
      return part ? (part.versions[String(block.version ?? part.latest)] ?? null) : null;
    });
    expect(Buffer.from(rendered)).toEqual(Buffer.from(c.expected));
  });

  it('runs every shared case', () => {
    expect((cases as RenderCase[]).length).toBe(15);
  });

  it('trims only spaces, tabs, CR and LF from a segment', () => {
    expect(trimSegment(' \t\r\n x \n')).toBe('x');
    expect(trimSegment(' x ')).toBe(' x ');
  });

  it('renders a new part box by its text, and reads blocks leniently as the proxy does', () => {
    const blocks: InstructionBlock[] = [{ type: 'text', text: 'Intro.' }, { type: 'newpart', name: 'N', text: ' New text. ' }];
    expect(renderBlocks(blocks)).toBe('Intro.\n\nNew text.');
    expect(blocksOf([{ type: 'text' }, { type: 'part', partId: 'p' }, { type: 'newpart' }])).toEqual([{ type: 'text', text: '' }, { type: 'part', partId: 'p', version: null }, { type: 'newpart', name: '', text: '' }]);
    expect(blocksOf([{ type: 'part' }])).toBeNull();
    expect(blocksOf([{ type: 'part', partId: 'p', version: 1.5 }])).toBeNull();
    expect(blocksOf([{ type: 'html', text: 'x' }])).toBeNull();
    expect(blocksOf('text')).toBeNull();
    expect(frozenOf({ p: { name: 'P', version: 2, text: 't' }, q: 'junk' })).toEqual({ p: { name: 'P', version: 2, text: 't' } });
  });

  it('a part turned into text joins the text beside it, and the instruction reads the same (the proxy\'s partAsText)', () => {
    const frozen: Record<string, FrozenPart> = { 'PRT-2': { name: 'Other', version: 1, text: 'Other part.' } };
    const before: InstructionBlock[] = [
      { type: 'text', text: 'Be brief.\n\n' }, { type: 'part', partId: 'PRT-1', version: null }, { type: 'text', text: '  More.  ' },
      { type: 'part', partId: 'PRT-2', version: null }, { type: 'text', text: '\n' }, { type: 'text', text: 'Last.' },
    ];
    const after = partAsText(before, 'PRT-1', 'Cite sources.\n');
    expect(after).toEqual([{ type: 'text', text: 'Be brief.\n\nCite sources.\n\nMore.' }, { type: 'part', partId: 'PRT-2', version: null }, { type: 'text', text: 'Last.' }]);
    expect(renderBlocks(after, frozen)).toBe(renderBlocks(before, frozen, (b) => (b.partId === 'PRT-1' ? 'Cite sources.\n' : null)));
    expect(partAsText([{ type: 'part', partId: 'PRT-1', version: null }], 'PRT-1', 'Only.')).toEqual([{ type: 'text', text: 'Only.' }]);
    expect(partAsText([{ type: 'text', text: ' Kept as typed ' }], 'PRT-1', 'x')).toEqual([{ type: 'text', text: ' Kept as typed ' }]);
  });

  it('the refresh script copies a fixtures file and checks the copy', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'render-fixtures-'));
    try {
      const script = path.join(__dirname, '..', '..', 'scripts', 'refreshRenderFixtures.js');
      const target = path.join(__dirname, 'fixtures', 'render', 'cases.json');
      const source = path.join(dir, 'cases.json');
      fs.writeFileSync(source, fs.readFileSync(target, 'utf8'));
      expect(execFileSync(process.execPath, [script, '--check', source], { encoding: 'utf8' })).toContain('matches');
      fs.writeFileSync(source, JSON.stringify([{ name: 'x', blocks: [], expected: '' }]));
      expect(() => execFileSync(process.execPath, [script, '--check', source], { stdio: 'pipe' })).toThrow();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
