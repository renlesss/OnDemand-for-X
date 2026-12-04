#!/usr/bin/env node
'use strict';
/*
 *   node tools/check-themes.js            checks the files of themes/ against the rules of the gallery (tools/lib/themes-data.js)
 *                                         and exits with 1 on any problem. It also says, without failing, when the gallery pages
 *                                         are older than the themes.
 *   node tools/check-themes.js --write    also makes themes/README.md and the "Themes" section of index.html and ar/index.html
 *                                         again from the themes and their pictures (npm run themes:write)
 *
 * The pictures are drawn by tools/themes-gallery.cjs (npm run themes:images). The check is part of `npm run check`, so a pull
 * request that adds one theme file is checked by the CI; the pictures and the pages are made after the merge, so whoever
 * shares a theme has nothing else to run.
 */
const fs = require('fs');
const path = require('path');
const Data = require('./lib/themes-data.js');
const Pages = require('./lib/themes-pages.js');

const write = process.argv.includes('--write');
if (write && process.env.XOD_THEMES_DIR) { console.error('XOD_THEMES_DIR is for the tests: the pages are made only from themes/'); process.exit(1); }
const rel = (p) => path.relative(Data.ROOT, p).split(path.sep).join('/');

const files = Data.community();
const problems = [];
for (const e of files) for (const m of e.errors) problems.push(`themes/${e.file}: ${m}`);
if (problems.length) {
  console.error(`${problems.length} problem(s) in themes/:\n - ${problems.join('\n - ')}`);
  process.exit(1);
}
const entries = [...Data.builtins(), ...files];

// the pictures every theme needs
const missing = [];
for (const e of entries) {
  for (const look of Data.looks(e.theme)) {
    if (!fs.existsSync(path.join(Data.PICTURES, Data.pictureName(e.theme, look)))) { missing.push(e.theme.id); break; }
  }
}

function pngSize(name) {
  const file = path.join(Data.PICTURES, name);
  const b = fs.readFileSync(file);
  if (b.length < 24 || b.readUInt32BE(0) !== 0x89504e47) throw new Error(`${rel(file)} is not a PNG picture`);
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

const targets = [
  { file: 'themes/README.md', make: () => Pages.readme(entries, { sizeOf: pngSize }) },
  { file: 'index.html', make: (now) => Pages.page(now, 'en', entries, { sizeOf: pngSize }) },
  { file: 'ar/index.html', make: (now) => Pages.page(now, 'ar', entries, { sizeOf: pngSize }) },
];

const community = files.length;
const builtin = entries.length - community;
console.log(`themes OK (${community} theme file${community === 1 ? '' : 's'} in themes/, ${builtin} built in)`);

if (missing.length) {
  const list = [...new Set(missing)].join(', ');
  if (write) {
    console.error(`\nNo picture yet for: ${list}. Draw them first: npm run themes:images -- ${[...new Set(missing)].join(' ')}`);
    process.exit(1);
  }
  console.log(`note: no picture yet for ${list}: npm run themes:images -- ${[...new Set(missing)].join(' ')}, then npm run themes:write`);
  process.exit(0);
}

let stale = 0;
for (const t of targets) {
  const full = path.join(Data.ROOT, t.file);
  const now = fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : '';
  const made = t.make(now);
  if (made === now) continue;
  if (write) {
    fs.writeFileSync(full, made);
    console.log(`wrote ${t.file}`);
  } else {
    stale++;
    console.log(`note: ${t.file} is not up to date with themes/`);
  }
}
if (stale) console.log('note: npm run themes:write makes the gallery pages again (a pull request does not need it: the maintainer runs it after the merge)');
