#!/usr/bin/env node
// The Mac build's index.html must reference its assets by absolute path: the app scheme is a
// standard scheme with a host, so /static/... resolves from the root on every route, where a
// relative ./static/... resolves against the page's own path and breaks on a nested route such as
// /build/:id (the logo and the lazy chunks go missing, and a cold load there is blank).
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
    console.error(`${indexFile} references no /static/ asset; the build looks wrong.`);
    process.exit(1);
}
console.log(`${path.relative(process.cwd(), indexFile)}: ${absolute} absolute asset reference(s), no relative ./static/ path.`);
