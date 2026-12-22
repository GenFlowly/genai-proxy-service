import { parseNote, serializeNote, withFields } from './frontmatter';

describe('note frontmatter', () => {
  it('reads the top-level keys and keeps nested blocks as written', () => {
    const { frontmatter, body } = parseNote('---\nname: dev-ports\ndescription: "Which: ports"\nmetadata:\n  type: project\n---\n\nThe body.\n');
    expect(frontmatter?.fields).toEqual({ name: 'dev-ports', description: 'Which: ports' });
    expect(frontmatter?.lines).toEqual(['name: dev-ports', 'description: "Which: ports"', 'metadata:', '  type: project']);
    expect(body).toBe('\nThe body.\n');
  });

  it('treats a note with no frontmatter, or an unclosed one, as body only', () => {
    expect(parseNote('# Title\n\ntext').frontmatter).toBeNull();
    expect(parseNote('---\nname: x\n').frontmatter).toBeNull();
  });

  it('adds our keys without losing theirs, replacing a key already there', () => {
    const { frontmatter, body } = parseNote('---\nname: a\nimportedAt: old\nmetadata:\n  type: user\n---\nbody');
    const updated = withFields(frontmatter, { source: 'claude-code /Users/p/.claude/projects/x/memory/a.md', importedAt: '2026-12-21T00:00:00.000Z' });
    expect(serializeNote(updated, body)).toBe(
      '---\nname: a\nimportedAt: 2026-12-21T00:00:00.000Z\nmetadata:\n  type: user\nsource: claude-code /Users/p/.claude/projects/x/memory/a.md\n---\nbody',
    );
    expect(updated.fields.importedAt).toBe('2026-12-21T00:00:00.000Z');
  });

  it('quotes a value that needs it', () => {
    expect(withFields(null, { description: 'has "quotes" and: colons' }).lines).toEqual(['description: "has \\"quotes\\" and: colons"']);
    expect(parseNote(serializeNote(withFields(null, { description: 'has "quotes" and: colons' }), '')).frontmatter?.fields.description).toBe('has "quotes" and: colons');
  });
});
