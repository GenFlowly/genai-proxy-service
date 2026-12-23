#!/usr/bin/env node
// The Mac build's index.html may reference its assets by relative path only: the app scheme serves
// the build from a folder, where an absolute /static/ path points nowhere.
const fs = require('fs');
const path = require('path');

const dir = path.resolve(__dirname, '..', process.argv[2] || 'build-mac');
const indexFile = path.join(dir, 'index.html');
if (!fs.existsSync(indexFile)) {
    console.error(`No ${indexFile}: run the Mac build first.`);
    process.exit(1);
}

const html = fs.readFileSync(indexFile, 'utf8');
const absolute = html.match(/["'(]\/static\/[^"')]*/g) || [];
if (absolute.length > 0) {
    console.error(`${indexFile} references assets by absolute path; the Mac build needs PUBLIC_URL=. so they are relative:`);
    absolute.forEach((ref) => console.error(`  ${ref.slice(1)}`));
    process.exit(1);
}
const relative = (html.match(/["'(]\.\/static\/[^"')]*/g) || []).length;
console.log(`${path.relative(process.cwd(), indexFile)}: ${relative} relative asset reference(s), no absolute /static/ path.`);
