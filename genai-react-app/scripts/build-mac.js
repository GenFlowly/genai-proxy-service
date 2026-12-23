#!/usr/bin/env node
// The web app's Mac build: `.env.mac.<target>` applied over the shell's environment (the file is
// the whole truth of a Mac build, so a deploy job's Auth0 ids never reach it), CI=true so a
// precache-limit warning fails it, output under build-mac/, then the relative-path check.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const dotenv = require('dotenv');

const TARGETS = ['development', 'production'];
const OUTPUT_DIR = 'build-mac';

const target = process.argv[2];
if (!TARGETS.includes(target)) {
    console.error(`Usage: node scripts/build-mac.js <${TARGETS.join('|')}>`);
    process.exit(2);
}

const root = path.resolve(__dirname, '..');
const envFile = path.join(root, `.env.mac.${target}`);
Object.assign(process.env, dotenv.parse(fs.readFileSync(envFile)), { CI: 'true', BUILD_PATH: OUTPUT_DIR });

const run = (command, args) => {
    const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', env: process.env });
    if (result.status !== 0) process.exit(result.status ?? 1);
};

run(process.execPath, [require.resolve('react-scripts/bin/react-scripts.js'), 'build']);
run(process.execPath, [path.join(__dirname, 'check-mac-build.js'), OUTPUT_DIR]);
