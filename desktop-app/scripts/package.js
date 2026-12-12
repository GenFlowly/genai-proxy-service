/*
 * Makes an unsigned Mac app in out/<target>/. The target decides which web app the window shows:
 *   node scripts/package.js development   -> https://development.genflowly.com
 *   node scripts/package.js production    -> https://genflowly.com
 */
const fs = require('fs');
const path = require('path');

const TARGETS = ['local', 'development', 'production'];
const root = path.join(__dirname, '..');

async function main() {
  const target = process.argv[2] || 'development';
  if (!TARGETS.includes(target)) {
    console.error(`Unknown target "${target}". Use one of: ${TARGETS.join(', ')}`);
    process.exit(64);
  }
  const marker = path.join(root, 'dist', 'build-target.json');
  fs.writeFileSync(marker, JSON.stringify({ target }));
  try {
    const { packager } = await import('@electron/packager');
    const paths = await packager({
      dir: root,
      name: 'Unbiase Code',
      out: path.join(root, 'out', target),
      overwrite: true,
      platform: 'darwin',
      arch: process.arch,
      icon: path.join(root, 'assets', 'icon.icns'),
      appBundleId: target === 'production' ? 'com.unbiase.code' : `com.unbiase.code.${target}`,
      appCategoryType: 'public.app-category.productivity',
      asar: true,
      prune: true,
      ignore: [
        /^\/src($|\/)/,
        /^\/test($|\/)/,
        /^\/scripts($|\/)/,
        /^\/(out|coverage|test-results|playwright-report|\.dev-app)($|\/)/,
        /^\/(tsconfig.*|jest\.config\.js|playwright\.config\.ts|eslint\.config\.mjs|README\.md|\.gitignore)$/,
      ],
    });
    console.log(`Built ${paths.join(', ')}`);
  } finally {
    // Unpackaged runs must keep showing the local dev server.
    fs.rmSync(marker, { force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
