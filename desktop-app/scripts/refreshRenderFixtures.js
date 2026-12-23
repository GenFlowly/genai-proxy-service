/*
 * Copies the proxy's block-rendering fixtures into this app's tests, so the Mac's renderer is held
 * to the server's text byte for byte (src/facade/instructionRenderer.ts).
 *
 *   node scripts/refreshRenderFixtures.js [cases.json]   copies the given file, by default the
 *                                                        proxy's in this checkout
 *   node scripts/refreshRenderFixtures.js --check [cases.json]   exits 1 when the copy differs
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DEFAULT_SOURCE = path.join(ROOT, '..', 'genai-proxy-server', 'src', 'test', 'resources', 'render-fixtures', 'cases.json');
const TARGET = path.join(ROOT, 'test', 'facade', 'fixtures', 'render', 'cases.json');

const args = process.argv.slice(2);
const check = args.includes('--check');
const source = path.resolve(args.find((arg) => arg !== '--check') ?? DEFAULT_SOURCE);
if (!fs.existsSync(source)) {
  console.error(`No fixtures at ${source}.`);
  process.exit(2);
}
const text = fs.readFileSync(source, 'utf8');
const cases = JSON.parse(text);
if (!Array.isArray(cases) || cases.some((c) => typeof c.name !== 'string' || !Array.isArray(c.blocks) || typeof c.expected !== 'string')) {
  console.error(`${source} isn't a list of render cases.`);
  process.exit(2);
}
if (check) {
  const same = fs.existsSync(TARGET) && fs.readFileSync(TARGET, 'utf8') === text;
  console.log(same ? `${path.relative(ROOT, TARGET)} matches ${source}.` : `${path.relative(ROOT, TARGET)} differs from ${source}: run without --check.`);
  process.exit(same ? 0 : 1);
}
fs.mkdirSync(path.dirname(TARGET), { recursive: true });
fs.writeFileSync(TARGET, text);
console.log(`Copied ${cases.length} cases from ${source} to ${path.relative(ROOT, TARGET)}.`);
