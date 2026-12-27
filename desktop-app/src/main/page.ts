const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** For text between tags. */
export function escapeText(text: string): string {
  return text.replace(/[&<>]/g, (c) => ENTITIES[c]);
}

/** For an attribute's value, which also must not end its quotes. */
export function escapeAttribute(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ENTITIES[c]);
}

/**
 * What text can hide or change without being seen: controls, joiners, direction marks, blanks that
 * are no space, unassigned and private characters, enclosing marks, and a third mark in a row on
 * one letter (enough of them cover the lines above and below).
 */
const HIDDEN = String.raw`[\p{C}\p{Zl}\p{Zp}\p{Me}\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Zs}|(?<=\p{M}\p{M})\p{M}`;
const HIDDEN_CHARACTERS = new RegExp(HIDDEN, 'gu');
const spell = (c: string) => `\\u{${c.codePointAt(0)!.toString(16).padStart(4, '0')}}`;

/** Text with every hidden character spelled out (`\u{202e}`), for a value that has to be read exactly. */
export function spelled(text: string): string {
  return text.replace(HIDDEN_CHARACTERS, spell);
}

/** The scripts whose letters carry several marks each, or are joined and parted by U+200C and U+200D. */
const MARKED_SCRIPTS = [
  'Arabic', 'Syriac', 'Hebrew', 'Thaana', 'Nko', 'Mongolian', 'Devanagari', 'Bengali', 'Gurmukhi', 'Gujarati', 'Oriya', 'Tamil', 'Telugu', 'Kannada', 'Malayalam', 'Sinhala',
  'Thai', 'Lao', 'Tibetan', 'Myanmar', 'Khmer', 'Tai_Tham', 'Balinese', 'Javanese', 'Sundanese', 'Cham',
];
/** A letter of such a script with the marks of its own script, and what joins it to the next one or parts them (U+200D also gives the last letter of a word its form). Khmer's two vowels that are never seen are none of them. */
const MARKED = MARKED_SCRIPTS.map((script) => {
  const mark = String.raw`[[\p{Script_Extensions=${script}}&&\p{M}]--[\u17B4\u17B5]]`;
  const letter = String.raw`[\p{Script_Extensions=${script}}&&\p{L}]`;
  return `${letter}(?:[\\u200C\\u200D]?${mark})*(?:\\u200D|\\u200C(?=${letter}))?`;
}).join('|');
const NO_ROOM = /\p{Mn}/u;
/** The most marks that take no room of their own on one letter of ordinary writing: a Burmese or Tibetan stack has six; a Thai or Lao letter two or three, all of them above it. */
const mostMarks = (text: string) => (/^[\u0E00-\u0EFF]/.test(text) ? 3 : 6);

/** What ordinary writing makes of characters that would be spelled out elsewhere: line ends, spaces of other widths, emoji (keycaps and the three flags made of tags among them), an ideograph's variant, and MARKED. */
const ORDINARY = [
  String.raw`\r?\n|\t|\p{Zs}`,
  String.raw`\p{Extended_Pictographic}[\u{1F3FB}-\u{1F3FF}]?[\uFE0E\uFE0F]?(?:\u200D\p{Extended_Pictographic}[\u{1F3FB}-\u{1F3FF}]?\uFE0F?)*(?:(?<=\u{1F3F4})\u{E0067}\u{E0062}(?:\u{E0065}\u{E006E}\u{E0067}|\u{E0073}\u{E0063}\u{E0074}|\u{E0077}\u{E006C}\u{E0073})\u{E007F})?`,
  String.raw`[0-9#*]\uFE0F?\u20E3`,
  String.raw`\p{Ideographic}[\uFE00-\uFE02\u{E0100}-\u{E01EF}]`,
].join('|');
const PROSE = new RegExp(String.raw`(?<ordinary>${ORDINARY})|(?<marked>${MARKED})|${HIDDEN}`, 'gv');

/** A letter with its marks: a mark that comes twice on it, or past mostMarks, is spelled out, since enough of them cover the lines above and below. */
function marked(text: string): string {
  const seen = new Set<string>();
  return Array.from(text, (c) => {
    if (!NO_ROOM.test(c)) return c;
    if (seen.has(c) || seen.size >= mostMarks(text)) return spell(c);
    seen.add(c);
    return c;
  }).join('');
}

/** Text a person wrote, as it was written in any language: only what hides, or changes how the text reads, is spelled out. */
export function spelledProse(text: string): string {
  return text.replace(PROSE, (...match) => {
    const groups = match.at(-1) as { ordinary?: string; marked?: string };
    return groups.ordinary ?? (groups.marked === undefined ? spell(match[0] as string) : marked(groups.marked));
  });
}

/** The most of a name a dialog shows. */
export const SHOWN_NAME = 60;

/**
 * A name from the account, an agent or a server as a dialog shows it: on one line, hidden characters
 * spelled out, and at most SHOWN_NAME characters, so no name can push or cover what it stands beside.
 */
export function shownName(name: string): string {
  // The slice only bounds the work; no name is that long by the time it is cut.
  const start = name.slice(0, SHOWN_NAME * 8);
  // Blanks alone would read as no name at all; a line's end is none in a name.
  const pieces = (start.trim() ? spelledProse(start) : spelled(start)).replace(/[\r\n\t]/g, spell);
  const characters = Array.from(pieces);
  if (characters.length <= SHOWN_NAME && name.length <= SHOWN_NAME * 8) return pieces;
  return `${characters.slice(0, SHOWN_NAME).join('')}…`;
}

/** A name inside a sentence of ours: as shownName, between marks that keep its direction to itself. `sentence` and macOS's own dialogs read them. */
export function named(name: string): string {
  return `\u2068${shownName(name)}\u2069`;
}

/** A name on a page: one line, cut with an ellipsis where it is too wide, its direction its own. */
export function nameHtml(name: string): string {
  return `<bdi class="name">${escapeText(shownName(name))}</bdi>`;
}

/** A sentence on a page: each `named` part as nameHtml shows it, and any hidden character outside them spelled out. */
export function sentence(text: string): string {
  return text.split(/(\u2068[^\u2068\u2069]*\u2069)/).map((part, i) => (i % 2 ? nameHtml(part.slice(1, -1)) : escapeText(spelledProse(part)))).join('');
}

/** A small page in the app's own style: a title, a line of text and links. Values are escaped here. */
export function simplePage(title: string, text: string, links: { href: string; label: string }[] = []): string {
  const actions = links.map((link) => `<a href="${escapeAttribute(link.href)}">${escapeText(link.label)}</a>`).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeText(title)}</title>
<style>body{font:15px -apple-system,system-ui,sans-serif;margin:0;display:grid;place-items:center;height:100vh;color:#1f2328;background:#fff}
@media (prefers-color-scheme:dark){body{color:#e6edf3;background:#0d1117}a{color:#58a6ff}}
main{max-width:28rem;padding:1.5rem}h1{font-size:1.25rem;margin:0 0 .5rem}p{margin:.25rem 0 1rem;color:#656d76}
nav{display:flex;gap:1.25rem}</style></head>
<body><main><h1>${escapeText(title)}</h1><p>${escapeText(text)}</p><nav>${actions}</nav></main></body></html>`;
}

/** A page for the window, as a data URL. */
export function dataPage(html: string): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}
