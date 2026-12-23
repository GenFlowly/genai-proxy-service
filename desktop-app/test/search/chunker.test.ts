import { CHUNK_CHARS, chunkNote, chunkTurn, estimateTokens, identifiers } from '../../src/search/chunker';

const paragraph = (word: string, n = 60) => Array.from({ length: n }, () => word).join(' ');

describe('the chunker', () => {
  it('keeps a turn that fits whole, with a tokens estimate', () => {
    expect(chunkTurn('Hello there, how are the tests?')).toEqual([{ text: 'Hello there, how are the tests?', tokens: 8 }]);
    expect(chunkTurn('   \n ')).toEqual([]);
  });

  it('packs a long turn by its paragraphs, each piece within the limit and none lost', () => {
    const paragraphs = Array.from({ length: 12 }, (_, i) => paragraph(`word${i}`));
    const pieces = chunkTurn(paragraphs.join('\n\n'));
    expect(pieces.length).toBeGreaterThan(1);
    for (const piece of pieces) expect(piece.text.length).toBeLessThanOrEqual(CHUNK_CHARS);
    expect(pieces.map((p) => p.text).join('\n\n')).toBe(paragraphs.join('\n\n'));
  });

  it('cuts a paragraph longer than the limit at a line end, then a space, then hard', () => {
    const lines = Array.from({ length: 40 }, (_, i) => `line ${i} ${paragraph('x', 20)}`).join('\n');
    const pieces = chunkTurn(lines);
    for (const piece of pieces) expect(piece.text.length).toBeLessThanOrEqual(CHUNK_CHARS);
    expect(pieces.map((p) => p.text).join('\n').replace(/\s+/g, ' ')).toBe(lines.replace(/\s+/g, ' '));
    const solid = 'y'.repeat(4500);
    expect(chunkTurn(solid).map((p) => p.text.length)).toEqual([2000, 2000, 500]);
  });

  it('keeps a short note whole and splits a long one on its headings, keeping code fences together', () => {
    expect(chunkNote('# Memory\n\nA short note.')).toHaveLength(1);
    const note = ['# Title', paragraph('intro'), '## First', paragraph('alpha'), '```', '# not a heading', paragraph('code', 10), '```', '## Second', paragraph('beta')].join('\n\n');
    const pieces = chunkNote(note, 100);
    expect(pieces.map((p) => p.text.split('\n')[0])).toEqual(['# Title', '## First', '## Second']);
    expect(pieces[1].text).toContain('# not a heading');
  });

  it('splits a long section of a note by its paragraphs', () => {
    const note = ['# Only', ...Array.from({ length: 10 }, (_, i) => paragraph(`p${i}`))].join('\n\n');
    const pieces = chunkNote(note, 100, 800);
    expect(pieces.length).toBeGreaterThan(2);
    for (const piece of pieces) expect(piece.text.length).toBeLessThanOrEqual(800);
  });

  it('estimates tokens at about four characters each', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('a'.repeat(2000))).toBe(500);
  });

  it('picks identifiers out of text: underscores, camel case, file names, paths and digits, not plain words', () => {
    const text = 'Fix useVersionedDraft in historyIndex.ts under src/agent-data; ERR_PACKAGE_PATH_NOT_EXPORTED came from sqlite3 and the plain words stay out. useVersionedDraft again.';
    expect(identifiers(text)).toEqual(['useVersionedDraft', 'historyIndex.ts', 'src/agent-data', 'ERR_PACKAGE_PATH_NOT_EXPORTED', 'sqlite3']);
    expect(identifiers('a_b ab')).toEqual([]);
    expect(identifiers(Array.from({ length: 300 }, (_, i) => `name_${i}`).join(' '), 50)).toHaveLength(50);
  });
});
