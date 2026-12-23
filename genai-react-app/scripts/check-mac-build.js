#!/usr/bin/env node
// The Mac build's index.html must reference its assets by absolute path (/static/...): the app scheme
// serves the build from its root (unbiase-app://app/), so an absolute path works on every route, while
// a relative ./static/ path resolves under the route and breaks on a deep one such as
// /settings/mac-app/search (the header logo showed broken there).
const fs = require('fs');
const path = require('path');

const dir = path.resolve(__dirname, '..', process.argv[2] || 'build-mac');
const indexFile = path.join(dir, 'index.html');
if (!fs.existsSync(indexFile)) {
    console.error(`No ${indexFile}: run the Mac build first.`);
    process.exit(1);
}

const html = fs.readFileSync(indexFile, 'utf8');
const relative = html.match(/["'(]\.\/static\/[^"')]*/g) || [];
if (relative.length > 0) {
    console.error(`${indexFile} references assets by relative path; the Mac build needs PUBLIC_URL=/ so they are absolute:`);
    relative.forEach((ref) => console.error(`  ${ref.slice(1)}`));
    process.exit(1);
}
const absolute = (html.match(/["'(]\/static\/[^"')]*/g) || []).length;
if (absolute === 0) {
    console.error(`${indexFile} references no /static/ asset: not a build of this app.`);
    process.exit(1);
}
console.log(`${path.relative(process.cwd(), indexFile)}: ${absolute} absolute asset reference(s), no relative ./static/ path.`);
