#!/usr/bin/env node
// Writes the build's `_headers` for Cloudflare Pages (scripts/securityHeaders.js) from the environment
// `react-scripts build` read: the shell's first, then the .env files, in react-scripts' own order.
const fs = require('fs');
const path = require('path');

process.env.NODE_ENV = process.env.NODE_ENV || 'production';
require('react-scripts/config/env');
const paths = require('react-scripts/config/paths');
const { securityHeaders } = require('./securityHeaders');

const staticFile = path.join(paths.appPublic, '_headers');
const staticRules = fs.existsSync(staticFile) ? fs.readFileSync(staticFile, 'utf8') : '';
const target = path.join(paths.appBuild, '_headers');
fs.writeFileSync(target, securityHeaders(process.env, staticRules));
const shown = path.relative(process.cwd(), target);
console.log(`${shown.startsWith('..') ? target : shown}: security headers for this build's hosts written.`);
