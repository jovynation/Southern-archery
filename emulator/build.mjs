// Bundles the emulator and front end into single self-contained HTML files.
//   dist/pocket32.html  page body for publishing as an artifact
//   dist/index.html     standalone page to open locally or host anywhere
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

fs.mkdirSync('dist', { recursive: true });
const js = execFileSync('npx', ['--yes', 'esbuild@0.24.0', 'web/main.js', '--bundle', '--format=iife',
  '--minify', '--target=es2020', '--legal-comments=none'], { encoding: 'utf8', maxBuffer: 1 << 26 });
const safe = js.replace(/<\/script/gi, '<\\/script');
const template = fs.readFileSync('web/template.html', 'utf8');
const page = template.replace('<!--SCRIPT-->', () => `<script>${safe}</script>`);
fs.writeFileSync('dist/pocket32.html', page);
const full = `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n` +
  `<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">\n` +
  `<style>:root{padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)}[hidden]{display:none!important}</style>\n` +
  `</head>\n<body>\n${page}\n</body>\n</html>\n`;
fs.writeFileSync('dist/index.html', full);
console.log(`dist/pocket32.html ${(page.length / 1024).toFixed(1)} KB, dist/index.html ${(full.length / 1024).toFixed(1)} KB`);
