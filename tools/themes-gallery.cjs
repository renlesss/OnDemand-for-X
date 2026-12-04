#!/usr/bin/env node
'use strict';
/*
 * Draws the pictures of the theme gallery from the REAL extension on the SIMULATED X page of the tests (made-up posts, no
 * real accounts, no X logo). The posts are hidden: only the "Batch finished" panel stays, on a plain page in X's colours.
 *
 *   node tools/themes-gallery.cjs                 every built-in theme and every file of themes/
 *   node tools/themes-gallery.cjs ocean sand      only these ids
 *
 * Writes docs/themes/<id>-light.png and <id>-dark.png for a theme that follows X's light and dark, and <id>.png for a theme
 * that always looks the same. Run it after a theme is added or changed, then run `npm run themes:write` for the pages.
 * Every animation is stopped at a fixed moment, so a second run draws the same pictures (the text uses the fonts of the machine).
 */
const fs = require('fs');
const path = require('path');
const { chromium, CHROME, openHome, gotoEnd, sleep } = require('../test/run-tests.cjs');
const Data = require('./lib/themes-data.js');

const VIEWPORT = { width: 572, height: 760 };   // the panel is at most 520 wide: the rest is room for its shadow and glow
const HEIGHT = 288;                             // CSS pixels of every picture; the panel sits at the bottom, a scene above it has room
const BELOW = 44;                               // room under the panel for its shadow
const BURST_AT = 380;                           // milliseconds into the confetti
const SETTLED = 1800;                           // milliseconds into everything else: the entrance is over and the scene is running

// In the page: when the panel shows, stop every animation at a fixed moment (the confetti early, all the rest settled).
function freezeWhenShown([burstAt, settled]) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const look = () => {
      const g = document.getElementById('xod-gate');
      if (g && g.classList.contains('xod-on') && getComputedStyle(g).visibility === 'visible') {
        // the animations of the panel exist after the next style update
        requestAnimationFrame(() => requestAnimationFrame(() => {
          for (const a of document.getAnimations()) {
            try {
              const el = a.effect && a.effect.target;
              a.pause();
              a.currentTime = el && el.classList && el.classList.contains('xod-bp') ? burstAt : settled;
            } catch (e) { /* an animation that cannot be moved stays as it is */ }
          }
          resolve(true);
        }));
        return;
      }
      if (performance.now() - t0 > 9000) { resolve(false); return; }
      requestAnimationFrame(look);
    };
    look();
  });
}

async function draw(browser, entry, look) {
  const builtin = entry.kind === 'builtin';
  const { ctx, page, errors } = await openHome(browser, {
    mobile: true,
    viewport: VIEWPORT,
    query: `?theme=${look.x}`,                                    // X's own mode: light, dim or dark
    settings: { lang: 'en', theme: builtin ? entry.theme.id : 'default' },
  });
  try {
    if (!builtin) {
      // a theme of the person's own: the extension reads it like a theme made in the editor
      await page.evaluate((list) => window.dispatchEvent(new StorageEvent('storage', { key: 'xod-themes', newValue: JSON.stringify({ v: 1, list }) })), [entry.theme]);
      await page.evaluate((id) => window.__xod.set({ theme: id }), entry.theme.id);
    }
    const got = await page.evaluate(() => window.__xod.theme().id);
    if (got !== entry.theme.id) throw new Error(`the extension did not take the theme (it shows "${got}")`);
    await page.addStyleTag({ content: 'body > *:not(#xod-root) { visibility: hidden !important; }' });
    const frozen = page.evaluate(freezeWhenShown, [BURST_AT, SETTLED]);
    await gotoEnd(page, { wait: 0 });
    if (!(await frozen)) throw new Error('the panel did not show');
    await sleep(80);
    const g = await page.evaluate(() => { const r = document.getElementById('xod-gate').getBoundingClientRect(); return { bottom: r.bottom, height: r.height }; });
    if (g.height + BELOW + 24 > HEIGHT) throw new Error(`the panel is ${Math.round(g.height)} px high: the picture would cut it off`);
    const bottom = Math.min(VIEWPORT.height, Math.round(g.bottom + BELOW));
    const clip = { x: 0, y: bottom - HEIGHT, width: VIEWPORT.width, height: HEIGHT };
    const png = await page.screenshot({ clip, caret: 'hide' });
    if (errors.length) throw new Error(`errors on the page: ${errors.slice(0, 3).join(' | ')}`);
    return png;
  } finally { await ctx.close(); }
}

async function main() {
  const only = process.argv.slice(2);
  const files = Data.community();
  const broken = files.filter((e) => e.errors.length);
  if (broken.length) {
    for (const e of broken) console.error(`themes/${e.file}: ${e.errors.join('; ')}`);
    console.error('Fix these first (node tools/check-themes.js).');
    process.exit(1);
  }
  const entries = [...Data.builtins(), ...files];
  for (const id of only) if (!entries.some((e) => e.theme.id === id)) { console.error(`no theme with the id "${id}"`); process.exit(1); }
  fs.mkdirSync(Data.PICTURES, { recursive: true });

  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-smooth-scrolling'] });
  const wanted = new Set();
  let failed = 0;
  try {
    for (const entry of entries) {
      for (const look of Data.looks(entry.theme)) {
        const name = Data.pictureName(entry.theme, look);
        wanted.add(name);
        if (only.length && !only.includes(entry.theme.id)) continue;
        try {
          const png = await draw(browser, entry, look);
          fs.writeFileSync(path.join(Data.PICTURES, name), png);
          console.log(`${name}  ${(png.length / 1024).toFixed(0)} KB`);
        } catch (e) {
          failed++;
          console.error(`${name}: ${e.message}`);
        }
      }
    }
  } finally { await browser.close(); }

  if (!only.length && !failed) {          // a picture of a theme that is gone is removed
    for (const f of fs.readdirSync(Data.PICTURES)) {
      if (f.endsWith('.png') && !wanted.has(f)) { fs.unlinkSync(path.join(Data.PICTURES, f)); console.log(`removed ${f}`); }
    }
  }
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
