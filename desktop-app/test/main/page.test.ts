import { nameHtml, named, sentence, SHOWN_NAME, shownName, spelled, spelledProse, textHtml } from '../../src/main/page';

describe('names and values as the dialogs show them (UA-803)', () => {
  it('spells out what is not seen, or changes how the rest is read', () => {
    expect(spelled('a\u202eb\u200bc\nd\u00a0e\u2800f\u3164g\u{e0041}h\u00adi')).toBe('a\\u{202e}b\\u{200b}c\\u{000a}d\\u{00a0}e\\u{2800}f\\u{3164}g\\u{e0041}h\\u{00ad}i');
    expect(spelled('plain words, 日本語, ñ, caffe\u0300, 🏠')).toBe('plain words, 日本語, ñ, caffe\u0300, 🏠');
    // Enough marks on a letter cover the lines around it: two stay, the rest are spelled out, an enclosing one always.
    expect(spelled(`a${'\u0301'.repeat(4)}`)).toBe('a\u0301\u0301\\u{0301}\\u{0301}');
    expect(spelled('a\u20dd')).toBe('a\\u{20dd}');
    expect(spelled('\ud800x')).toBe('\\u{d800}x');
  });

  it.each([
    ['French spaces', 'Été\u00a0: 10\u202f000\u00a0€ «\u202foui\u202f»'], ['Japanese spaces', '葛城\u3000様'], ['keycaps', 'Step 1\ufe0f\u20e3 and #\ufe0f\u20e3'],
    ['flags', '🏴\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f} 🇮🇳 🏳️‍🌈 👩🏽‍🚒 👁️‍🗨️ ☎︎'], ['Persian', 'می\u200cخواهم این پرونده\u200cها را'], ['the short form of the Islamic year', '١٤٤٦ ه\u200d'], ['Arabic with its vowels', 'بِسْمِ ٱللَّٰهِ ٱلرَّحْمَٰنِ'], ['Hebrew with its points', 'בְּרֵאשִׁ֖ית בָּרָ֣א יְרוּשָׁלִַ֔ם'],
    ['Hindi', 'क़ीं ज़िंदगी क्\u200dष र्\u200cक'], ['Bengali', 'র\u200d্যাম স্ত্রী'], ['Tamil', 'ஸ்ரீ கௌரவம்'], ['Sinhala', 'ශ්\u200dරී ලංකා'], ['Malayalam', 'അവന്\u200d സ്ത്രീ'], ['Burmese', 'ကြောင့် မြန်မာ လွှို့ဝှက်'], ['Khmer', 'ខ្ញុំ ស្ត្រី'],
    ['Thai', 'ที่นี่ น้ำ กิ๊ฟ'], ['Lao', 'ທີ່ນີ້'], ['Tibetan', 'བསྒྲུབས་ ཧཱུྃ'], ['Mongolian', 'ᠮᠣᠩᠭᠣᠯ\u180b'], ['Vietnamese, its marks apart', 'tie\u0302\u0301ng Vie\u0323\u0302t'], ['Windows line ends', 'one\r\ntwo'],
  ])('leaves ordinary writing as it is, in a prompt and in a name: %s', (_what, text) => {
    expect(spelledProse(text)).toBe(text);
    if (!text.includes('\n')) expect(shownName(text)).toBe(text);
    // To the letter is another matter: a command says each.
    if (['\u00a0', '\u200c', '\u200d', '\u20e3', '\u202f', '\u3000'].some((c) => text.includes(c))) expect(spelled(text)).not.toBe(text);
  });

  it('spells out in prose what hides, or changes how the rest is read, among ordinary writing too', () => {
    for (const [text, shown] of [
      // Direction marks, whatever they stand beside.
      ['שלום\u200fa \u061cب \u2067x\u2069', 'שלום\\u{200f}a \\u{061c}ب \\u{2067}x\\u{2069}'],
      // A joiner where it joins nothing, or one after another.
      ['a\u200cb می\u200c\u200cخ م\u200c م\u200d\u200d', 'a\\u{200c}b می\\u{200c}\\u{200c}خ م\\u{200c} م\u200d\\u{200d}'],
      // One that ordinary writing in that script never has: between two letters that join anyway, away from the sign it stands beside, or in a script without any.
      ['سل\u200dام', 'سل\\u{200d}ام'], ['क\u200dष क\u200cि', 'क\\u{200d}ष क\\u{200c}ि'], ['של\u200dום של\u200cום', 'של\\u{200d}ום של\\u{200c}ום'], ['ก\u200dข ခ\u200dန ཀ\u200dཁ ក\u200dខ', 'ก\\u{200d}ข ခ\\u{200d}န ཀ\\u{200d}ཁ ក\\u{200d}ខ'],
      // The emoji that joins five.
      [Array(5).fill('👩').join('\u200d'), `${Array(4).fill('👩').join('\u200d')}\\u{200d}👩`],
      // Tags that spell a message, on a flag or on their own; variants that carry one.
      ['🏴\u{e0067}\u{e0062}\u{e0078}\u{e007f}', '🏴\\u{e0067}\\u{e0062}\\u{e0078}\\u{e007f}'], ['a\ufe0f 葛\u{e0100} 葛\ufe00', 'a\\u{fe0f} 葛\\u{e0100} 葛\\u{fe00}'],
      // Blanks that are letters or symbols; a vowel never seen.
      ['x\u3164\u2800\u115f', 'x\\u{3164}\\u{2800}\\u{115f}'], ['ក\u17b4', 'ក\\u{17b4}'], ['a\u20dd 1\u20dd', 'a\\u{20dd} 1\\u{20dd}'],
      // Marks enough to cover the lines around them.
      ['ก่่', 'ก่\\u{0e48}'], ['กิ่์ํ', 'กิ่์\\u{0e4d}'], [`བ${'\u0f74'.repeat(3)}`, 'བ\u0f74\\u{0f74}\\u{0f74}'], ['क\u093c\u0302', 'क\u093c\u0302'], ['क\u093c\u0902\u0302', 'क\u093c\u0902\\u{0302}'],
    ]) expect(spelledProse(text)).toBe(shown);
    // A pointed Hebrew letter has four, an Arabic one three; Thai three.
    expect(spelledProse('ש\u05c1\u05b8\u05bc\u0596\u05bd')).toBe('ש\u05c1\u05b8\u05bc\u0596\\u{05bd}');
    expect(spelledProse('ل\u064e\u0651\u0670\u0653')).toBe('ل\u064e\u0651\u0670\\u{0653}');
    // Seven different marks that take no room on one letter.
    expect(spelledProse('བ\u0f71\u0f72\u0f74\u0f7a\u0f7c\u0f7e\u0f80')).toBe('བ\u0f71\u0f72\u0f74\u0f7a\u0f7c\u0f7e\\u{0f80}');
    // A name of blanks alone says so.
    expect(shownName('\u00a0\u3000')).toBe('\\u{00a0}\\u{3000}');
  });

  it('is quick on the longest prompt a run has', () => {
    const started = Date.now();
    for (const text of ['Fix the failing test. ', 'ज़िंदगी ', 'ကြောင့်', '\u200c', 'क\u200d', 'a\u0301', '\u1100', 'क्', '👩\u200d']) textHtml(spelledProse(text.repeat(200_000 / text.length)));
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('a letter that others are joined to without end breaks into lines, and no other does', () => {
    const lines = (text: string) => textHtml(text).split('<wbr>');
    for (const joined of ['\u1100'.repeat(600), 'क्'.repeat(300), Array(200).fill('👩').join('\u200d')]) {
      expect(lines(joined).join('')).toBe(joined);
      for (const line of lines(joined)) expect(Array.from(line).length).toBeLessThanOrEqual(16);
    }
    for (const text of ['a'.repeat(600), '日本語'.repeat(200), 'ज़िंदगी '.repeat(50), '👨‍👩‍👧‍👦'.repeat(40), 'ကြောင့်'.repeat(40)]) expect(textHtml(text)).toBe(text);
    expect(textHtml(`<b>&${'\u1100'.repeat(17)}`)).toBe(`&lt;b&gt;&amp;${'\u1100'.repeat(16)}<wbr>\u1100`);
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
