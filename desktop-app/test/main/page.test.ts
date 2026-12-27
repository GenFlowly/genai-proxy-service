import { nameHtml, named, sentence, SHOWN_NAME, shownName, spelled, spelledProse } from '../../src/main/page';

describe('names and values as the dialogs show them (UA-803)', () => {
  it('spells out what is not seen, or changes how the rest is read', () => {
    expect(spelled('a\u202eb\u200bc\nd\u00a0e\u2800f\u3164g\u{e0041}h\u00adi')).toBe('a\\u{202e}b\\u{200b}c\\u{000a}d\\u{00a0}e\\u{2800}f\\u{3164}g\\u{e0041}h\\u{00ad}i');
    expect(spelled('plain words, 日本語, ñ, caffe\u0300, 🏠')).toBe('plain words, 日本語, ñ, caffe\u0300, 🏠');
    // Enough marks on a letter cover the lines around it: two stay, the rest are spelled out, an enclosing one always.
    expect(spelled(`a${'\u0301'.repeat(4)}`)).toBe('a\u0301\u0301\\u{0301}\\u{0301}');
    expect(spelled('a\u20dd')).toBe('a\\u{20dd}');
    expect(spelled('\ud800x')).toBe('\\u{d800}x');
  });

  it("keeps a person's line breaks, tabs and joined emoji in prose, and nothing else that hides", () => {
    expect(spelledProse('one\n\ttwo 👩‍💻 ❤️')).toBe('one\n\ttwo 👩‍💻 ❤️');
    expect(spelledProse('one\rtwo\u202e a\u200db')).toBe('one\\u{000d}two\\u{202e} a\\u{200d}b');
  });

  it(`a name is one line of at most ${SHOWN_NAME} characters`, () => {
    expect(shownName('Home NAS')).toBe('Home NAS');
    expect(shownName('👩‍💻 Laptop')).toBe('👩‍💻 Laptop');
    expect(shownName('a'.repeat(SHOWN_NAME))).toBe('a'.repeat(SHOWN_NAME));
    expect(shownName('a'.repeat(SHOWN_NAME + 1))).toBe(`${'a'.repeat(SHOWN_NAME)}…`);
    expect(shownName('\n'.repeat(20_000)).length).toBe(SHOWN_NAME + 1);
    // A long blank run is not trimmed to a harmless name.
    expect(shownName(`NAS${' '.repeat(20_000)}x`)).toMatch(/^NAS +…$/);
  });

  it('a sentence isolates its names, escapes everything, and spells out what a caller forgot to name', () => {
    expect(nameHtml('<b>\u2069')).toBe('<bdi class="name">&lt;b&gt;\\u{2069}</bdi>');
    expect(sentence(`Remove ${named('שרת <b>')} from this Mac?`)).toBe('Remove <bdi class="name">שרת &lt;b&gt;</bdi> from this Mac?');
    // A name can't end its own isolation, or start another.
    expect(sentence(`Remove ${named('x\u2069 \u2068y')}?`)).toBe('Remove <bdi class="name">x\\u{2069} \\u{2068}y</bdi>?');
    expect(sentence('raw \u202e <b>')).toBe('raw \\u{202e} &lt;b&gt;');
  });
});
