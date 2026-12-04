/*
 * End-to-end tests for OnDemand for X.
 *
 * A mock of X's home timeline (virtualised list, ads, "who to follow" modules, reposts,
 * For-you / Following tabs) talks to a fake X server through REAL XMLHttpRequest / fetch
 * calls, shaped like X's GraphQL timeline endpoints (cursors, Top / Bottom). The fake server
 * logs every request that really reaches it, so a test can prove that a parked request never
 * left the browser.
 *
 *   node tools/build.js                 (the last tests load the PACKAGED builds from dist/)
 *   node test/run-tests.cjs             run everything
 *   node test/run-tests.cjs parked      run tests whose name contains "parked"
 *
 * Environment (all optional):
 *   XOD_PLAYWRIGHT   path of the playwright module     XOD_CHROME       path of a Chromium/Chrome binary
 *   XOD_SRC          folder with content.js, hook.js…  XOD_EXT_DIR      unpacked extension for the packaged test
 *   XOD_CHROME_ARGS  extra Chromium flags
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

function loadPlaywright() {
  const tries = [process.env.XOD_PLAYWRIGHT, 'playwright', '/opt/npm-tools/node_modules/playwright'].filter(Boolean);
  for (const t of tries) {
    try { return require(t); } catch (e) { /* try the next one */ }
  }
  throw new Error('Playwright was not found: run `npm install` or set XOD_PLAYWRIGHT=/path/to/playwright');
}
const { chromium } = loadPlaywright();
const FeedGen = require('./feed-gen.js');

function findChrome() {
  if (process.env.XOD_CHROME) return process.env.XOD_CHROME;
  try {
    const p = chromium.executablePath();
    if (p && fs.existsSync(p)) return p;
  } catch (e) { /* fall through */ }
  const guess = '/opt/pw-browsers/chromium-1194/chrome-linux/chrome';
  return fs.existsSync(guess) ? guess : undefined;
}

const ROOT = path.resolve(__dirname, '..');
const SRC = process.env.XOD_SRC || path.join(ROOT, 'src');
const CHROME = findChrome();
const CSS = fs.readFileSync(path.join(SRC, 'content.css'), 'utf8');
const JS = fs.readFileSync(path.join(SRC, 'content.js'), 'utf8');
const THEMES_JS = fs.readFileSync(path.join(SRC, 'themes.js'), 'utf8');      // loaded before content.js, like the manifest does
const SCENES_JS = fs.readFileSync(path.join(SRC, 'scenes.js'), 'utf8');
const THEMES = require(path.join(SRC, 'themes.js'));                        // the same file, run in Node (no DOM needed)
const HOOK = fs.readFileSync(path.join(SRC, 'hook.js'), 'utf8');
const I18N = require('../tools/lib/i18n.js');
const LOCALES = I18N.loadLocales(process.env.XOD_LOCALES || path.join(ROOT, 'locales'));
const I18N_JS = I18N.source(LOCALES);             // what the build writes to i18n.js, loaded before content.js
const FEEDGEN = fs.readFileSync(path.join(__dirname, 'feed-gen.js'), 'utf8');
const MOCK = fs.readFileSync(path.join(__dirname, 'mock-x.html'), 'utf8').replace('/*FEEDGEN*/', () => FEEDGEN);
const FILTER = process.argv[2] || '';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];

/* ───────────────────────────── tiny test kit ───────────────────────────── */

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
function eq(actual, expected, msg) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${msg}\n        expected: ${b}\n        actual:   ${a}`);
}
function noErrors(errors) {
  assert(!errors.length, `page errors:\n        ${errors.join('\n        ')}`);
}
async function test(name, fn) {
  if (FILTER && !name.toLowerCase().includes(FILTER.toLowerCase())) return;
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS  ${name}  (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  } catch (e) {
    results.push({ name, ok: false, err: e.message });
    console.log(`FAIL  ${name}\n      ${e.message}`);
  }
}

/* ───────────────────────────── helpers for the theme tests ───────────────────────────── */

// "#rrggbb" -> "rgb(r, g, b)", the way the browser reports computed colours
const hexRgb = (hex) => { const c = THEMES.parseColor(hex); return `rgb(${c[0]}, ${c[1]}, ${c[2]})`; };
const THEME_IDS = THEMES.ids();
const SCENE_OF = { sand: 'buddy', neon: 'burst', hourglass: 'hourglass' };           // the built-in themes that carry a scene
const PATTERN_OF = { calm: 'dots', midnight: 'stars', sand: 'waves', neon: 'grid', paper: 'grid' };

// records every element.animate() call of the page (the entrance of the panel is one)
const spyAnimate = (page) => page.evaluate(() => {
  window.__anims = [];
  const orig = Element.prototype.animate;
  Element.prototype.animate = function (kf, opt) {
    window.__anims.push({ id: this.id, kf: JSON.parse(JSON.stringify(kf)), dur: opt && opt.duration });
    return orig.apply(this, arguments);
  };
});

/* ───────────────────────────── the fake X server ───────────────────────────── */

function makeServer(opt = {}) {
  return {
    log: [],                                            // every timeline request that really reached the server
    epoch: { HomeTimeline: 0, HomeLatestTimeline: 100 },
    latency: opt.latency === undefined ? 40 : opt.latency,
    failNext: 0,                                        // answer the next N timeline requests with HTTP 500
  };
}

async function handleGraphql(server, route) {
  const req = route.request();
  const url = new URL(req.url());
  const m = /\/graphql\/[^/]+\/([A-Za-z]+)$/.exec(url.pathname);
  const op = m ? m[1] : '';
  let variables = null;
  try {
    if (req.method() === 'GET') variables = JSON.parse(url.searchParams.get('variables'));
    else variables = JSON.parse(req.postData() || 'null').variables;
  } catch (e) { variables = null; }
  const rec = {
    op, method: req.method(), cursor: (variables && variables.cursor) || null,
    ctx: variables && variables.requestContext, count: variables && variables.count, t: Date.now(), status: 0,
  };
  server.log.push(rec);
  await sleep(server.latency);
  // a page may have given up on the request meanwhile (an aborted XHR, a closed page): that is not an error of the server
  const reply = async (o) => { try { await route.fulfill(o); } catch (e) { /* nobody is waiting any more */ } };

  if (op !== 'HomeTimeline' && op !== 'HomeLatestTimeline') {
    rec.status = 200;
    return reply({ status: 200, contentType: 'application/json', body: '{"data":{}}' });
  }
  if (server.failNext > 0) {
    server.failNext--;
    rec.status = 500;
    return reply({ status: 500, contentType: 'application/json', body: '{"errors":[{"message":"boom"}]}' });
  }
  let epoch;
  if (!rec.cursor) { server.epoch[op] += 1; epoch = server.epoch[op]; }
  const r = FeedGen.timeline({ op, cursor: rec.cursor, count: variables && variables.count, epoch });
  rec.status = r.status;
  return reply({ status: r.status, contentType: 'application/json', body: JSON.stringify(r.json) });
}

function routeMock(ctx, server, opt = {}) {
  return ctx.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin === 'https://x.com' && url.pathname === '/home') {
      const headers = opt.csp ? { 'content-security-policy': opt.csp } : {};
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', headers, body: MOCK });
    }
    if (url.origin === 'https://x.com' && url.pathname.startsWith('/i/api/graphql/')) return handleGraphql(server, route);
    if (url.origin === 'https://x.com') {
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>x</title>' });
    }
    if (url.protocol === 'chrome-extension:') return route.continue();      // the extension's own files (hook.js)
    return route.abort();
  });
}

const cursorReqs = (server, op) => server.log.filter((r) => r.cursor && (!op || r.op === op));

/* ───────────────────────────── page plumbing ───────────────────────────── */

function watchErrors(page) {
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(`console.error: ${m.text()}`);
  });
  return errors;
}

const cssInit = (css) => {
  const add = () => {
    const s = document.createElement('style');
    s.textContent = css;
    (document.head || document.documentElement).appendChild(s);
  };
  if (document.documentElement) add();
  else new MutationObserver((m, o) => { if (document.documentElement) { o.disconnect(); add(); } }).observe(document, { childList: true });
};

// stands for another extension that also wraps XMLHttpRequest and fetch
const foreignWrap = (who) => {
  window.__foreign = window.__foreign || [];
  const send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function () { window.__foreign.push(`${who}:send`); return send.apply(this, arguments); };
  const open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function () { window.__foreign.push(`${who}:open`); return open.apply(this, arguments); };
  const f = window.fetch;
  window.fetch = function () { window.__foreign.push(`${who}:fetch`); return f.apply(this, arguments); };
};

/*
 * opt: mobile, query, settings, server, testOpts
 *      control      no extension at all (the harness must be able to see deliveries)
 *      noHook       the extension without its page hook
 *      noUi         the page hook alone: the content script (the interface) never runs
 *      extWorldHook the hook file runs where `chrome.runtime.id` exists (a browser that ignores "world": "MAIN")
 *      foreign      two other scripts wrap XMLHttpRequest / fetch, one installed before the hook and one after it
 *      locale       the browser's language (default en-US)
 *      viewport     { width, height } instead of the default window / phone size
 *      hookLate     the hook is installed after X already made its first request
 *      lateContent  the content script is installed after the page finished loading
 *      noWait       do not wait for the first page
 *      noThemes     the theme files (themes.js, scenes.js) are missing     noScenes   only scenes.js is missing
 *      slowStorage  { ms, value }: the extension storage answers after ms milliseconds (the page-world hook is already up by then)
 */
async function openHome(browser, opt = {}) {
  const ctx = await browser.newContext({
    viewport: opt.viewport || (opt.mobile ? { width: 412, height: 800 } : { width: 1280, height: 900 }),
    isMobile: !!opt.mobile,
    hasTouch: !!opt.mobile,
    deviceScaleFactor: opt.mobile ? 2 : 1,
    locale: opt.locale || 'en-US',
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const server = makeServer(opt.server);
  await ctx.addInitScript((o) => { window.__XOD_TEST__ = o; }, opt.testOpts || {});
  const settings = { lang: 'en', ...(opt.settings || {}) };
  await ctx.addInitScript((s) => {
    try { if (localStorage.getItem('xod-settings') === null) localStorage.setItem('xod-settings', JSON.stringify(s)); } catch (e) { /* ignore */ }
  }, settings);
  if (opt.foreign) await ctx.addInitScript(foreignWrap, 'inner');
  if (opt.extWorldHook) {
    await ctx.addInitScript(() => { window.chrome = window.chrome || {}; window.chrome.runtime = { id: 'test-extension-id' }; });
    await ctx.addInitScript({ content: HOOK });
  } else if (!opt.control && !opt.noHook && !opt.hookLate) await ctx.addInitScript({ content: HOOK });     // like document_start in the page's own world
  if (opt.slowStorage) {
    // an extension storage that answers late; added after the hook has looked for the extension APIs (it would stand down)
    await ctx.addInitScript((o) => {
      window.chrome = window.chrome || {};
      window.chrome.runtime = { id: 'test-extension-id' };
      window.chrome.storage = {
        // get() takes one key or a list of keys, like the real one: the settings come from o.value, the person's own themes from o.themes
        local: {
          get(keys, cb) {
            const res = {};
            for (const k of [].concat(keys)) {
              if (k === 'xod-settings') res[k] = o.value;
              else if (k === 'xod-themes' && o.themes !== undefined) res[k] = o.themes;
            }
            setTimeout(() => cb(res), o.ms);
          },
          set() { /* not needed */ },
        },
        onChanged: { addListener() { /* not needed */ } },
      };
    }, opt.slowStorage);
  }
  if (opt.foreign) await ctx.addInitScript(foreignWrap, 'outer');
  if (!opt.control && !opt.noUi && !opt.lateContent) {
    await ctx.addInitScript(cssInit, CSS);
    await ctx.addInitScript({ content: I18N_JS });
    if (!opt.noThemes) await ctx.addInitScript({ content: THEMES_JS });
    if (!opt.noThemes && !opt.noScenes) await ctx.addInitScript({ content: SCENES_JS });
    await ctx.addInitScript({ content: JS });
  }
  await routeMock(ctx, server);
  const page = await ctx.newPage();
  const errors = watchErrors(page);
  await attach(page, opt);
  return { ctx, page, errors, server };
}

async function attach(page, opt = {}) {
  await page.goto(`https://x.com/home${opt.query || ''}`, { waitUntil: 'load' });
  if (opt.lateContent && !opt.control) {
    await page.addStyleTag({ content: CSS });
    await page.addScriptTag({ content: I18N_JS });
    await page.addScriptTag({ content: THEMES_JS });
    await page.addScriptTag({ content: SCENES_JS });
    await page.addScriptTag({ content: JS });
  }
  if (!opt.noWait) await page.waitForFunction(() => window.__mock && window.__mock.info().items > 0, null, { timeout: 8000 });
  if (opt.hookLate) await page.addScriptTag({ content: HOOK });
  if (!opt.control && !opt.noUi) await page.waitForFunction(() => window.__xod, null, { timeout: 8000 });
  if (!opt.control && !opt.noUi && !opt.noHook) await page.waitForFunction(() => window.__xod.state().ready, null, { timeout: 8000 });
  await sleep(150);
}

const until = (page, fn, arg, timeout = 6000) => page.waitForFunction(fn, arg, { timeout, polling: 50 });
const st = (page) => page.evaluate(() => window.__xod.state());
const mi = (page) => page.evaluate(() => window.__mock.info());

const panelVisible = (page) => page.evaluate(() => {
  const g = document.getElementById('xod-gate');
  return !!g && g.classList.contains('xod-on') && getComputedStyle(g).visibility === 'visible';
});

// is the last post of the page fully above the panel? (false = the panel covers its lower part)
const lastPostClearOfPanel = (page) => page.evaluate(() => {
  const gate = document.getElementById('xod-gate').getBoundingClientRect();
  const arts = [...document.querySelectorAll('article[data-pid]')].map((a) => a.getBoundingClientRect());
  const last = arts.sort((p, q) => q.bottom - p.bottom)[0];
  return last.bottom <= gate.top + 1;
});

const untilPanel = (page, on, timeout = 3000) => page.waitForFunction((want) => {
  const g = document.getElementById('xod-gate');
  const vis = !!g && g.classList.contains('xod-on') && getComputedStyle(g).visibility === 'visible';
  return vis === want;
}, on, { timeout, polling: 30 });

// scroll to the very end (X's list is re-rendered while we scroll) and let requests and the UI settle
async function gotoEnd(page, { wait = 600 } = {}) {
  for (let k = 0; k < 3; k++) {
    await page.evaluate(() => window.__mock.scrollToEnd());
    await sleep(120);
  }
  await sleep(wait);
}

async function wheelDownUntilStuck(page) {
  await page.mouse.move(640, 450);
  let last = -1;
  let same = 0;
  for (let k = 0; k < 500 && same < 10; k++) {
    await page.mouse.wheel(0, 300);
    await sleep(30);
    const y = await page.evaluate(() => window.__pos());
    if (Math.abs(y - last) < 1) same++; else { same = 0; last = y; }
  }
  await sleep(400);
}

// A real touch drag (finger moves up = page scrolls down) through the browser's input pipeline.
async function drag(cdp, x, y0, y1, steps = 12, delay = 16) {
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: y0 }] });
  for (let i = 1; i <= steps; i++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y0 + ((y1 - y0) * i) / steps }] });
    await sleep(delay);
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

async function swipeUntilStuck(cdp, page) {
  let same = 0;
  let last = -1;
  for (let k = 0; k < 150 && same < 4; k++) {
    await drag(cdp, 206, 500, 150);
    await sleep(220);
    const y = await page.evaluate(() => window.__pos());
    if (Math.abs(y - last) < 1) same++; else { same = 0; last = y; }
  }
  await sleep(500);
}

// ids of the posts that really exist in feed `epoch`, items [from, to)
function pidsOf(epoch, from, to) {
  const out = new Set();
  for (let i = from; i < to; i++) {
    const it = FeedGen.item(epoch, i);
    if (it.type !== 'module') out.add(it.pid);
  }
  return [...out];
}

/* ───────────────────────────────── tests ───────────────────────────────── */

async function main() {
  const browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--no-sandbox', '--disable-smooth-scrolling'],
  });

  /* ───────── the texts: every language complete and consistent ───────── */

  await test('locales: every language has exactly the keys of English, no markup, sane lengths; every key the code uses exists', async () => {
    const problems = I18N.validate(LOCALES);
    eq(problems, [], 'locale problems');
    // every text the script asks for (tx.something, T().something, st_<state>) must exist in the reference language
    const used = new Set();
    for (const m of JS.matchAll(/\b(?:tx|T\(\))\.([A-Za-z_]+)/g)) used.add(m[1]);
    // texts asked for by a prefix: T()[`st_${state}`], tx[`c_${key}`], and names('o_') in the editor's field table
    const prefixes = [...JS.matchAll(/\b(?:T\(\)|tx)\[`([a-z]+_)\$\{[^`]*\}`\]/g), ...JS.matchAll(/\bnames\('([a-z]+_)'\)/g)].map((m) => m[1]);
    for (const pre of prefixes) {
      for (const k of Object.keys(LOCALES.en)) if (k.startsWith(pre)) used.add(k);
    }
    for (const m of JS.matchAll(/\blabel: '([A-Za-z_]+)'/g)) used.add(m[1]);      // the editor's field table: { key: 'mode', label: 'edMode', ... }
    used.delete('dir');                                          // meta: comes from "_dir"
    const missing = [...used].filter((k) => !(k in LOCALES.en));
    eq(missing, [], 'texts the script uses but locales/en.json does not have');
    const unused = Object.keys(LOCALES.en).filter((k) => !k.startsWith('_') && !used.has(k));
    eq(unused, [], 'texts in locales/en.json that the script never uses (remove them, translators should not work on dead text)');
  });

  /* ───────── the core promise: the server is not asked until you press ───────── */

  await test('control: without the extension X fetches page after page by itself (the harness can see deliveries)', async () => {
    const { ctx, page, server } = await openHome(browser, { control: true });
    try {
      for (let k = 0; k < 6; k++) { await page.evaluate(() => window.__mock.scrollToEnd()); await sleep(350); }
      assert(cursorReqs(server).length >= 3, `expected several next-page requests, saw ${cursorReqs(server).length}`);
    } finally { await ctx.close(); }
  });

  await test('start: the first page is not delayed, nothing is parked, the chip says "active"', async () => {
    const { ctx, page, server, errors } = await openHome(browser);
    try {
      eq((await mi(page)).items, 20, 'posts of the first batch');
      eq(server.log.length, 1, 'requests so far');
      eq(server.log[0].cursor, null, 'the first request carries no cursor');
      const s = await st(page);
      eq(s.held, [], 'parked requests');
      eq(s.chip, 'on', 'chip state');
      assert(!(await panelVisible(page)), 'the panel must not show at the start');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('parked: at the end of the batch the next-page request is held back and the server is NOT contacted', async () => {
    const { ctx, page, server, errors } = await openHome(browser);
    try {
      await gotoEnd(page);
      const s = await st(page);
      eq(s.held.length, 1, 'parked requests');
      eq(s.held[0].op, 'HomeTimeline', 'which timeline');
      eq(s.held[0].why, 'bottom', 'the hook recognised the Bottom cursor from the server\'s own reply');
      eq(cursorReqs(server).length, 0, 'next-page requests that really reached the server');
      const m = await mi(page);
      eq(m.items, 20, 'posts delivered');
      assert(m.loading, 'X should still believe the page is loading (it waits for the reply)');
      assert(await panelVisible(page), 'panel not shown');
      eq(s.chip, 'waiting', 'chip state');

      // waiting costs nothing and nothing leaks: more scrolling, more time
      await sleep(1500);
      for (let k = 0; k < 4; k++) { await page.evaluate(() => window.__mock.scrollToEnd()); await sleep(100); }
      eq(cursorReqs(server).length, 0, 'requests after waiting and scrolling more');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('button: releases exactly one page, one request, the posts arrive, the panel goes away; the next page is parked again', async () => {
    const { ctx, page, server, errors } = await openHome(browser);
    try {
      await gotoEnd(page);
      await page.click('#xod-more');
      await until(page, () => window.__mock.info().items >= 40);
      eq(cursorReqs(server).length, 1, 'requests after the first press');
      eq(cursorReqs(server)[0].status, 200, 'status of the released request');
      await sleep(400);
      let s = await st(page);
      eq(s.held, [], 'nothing parked after the release');
      eq(s.chip, 'on', 'chip state');
      assert(!(await panelVisible(page)), 'panel still visible after the batch arrived');

      // the next batch: parked again, the server stays quiet until the next press
      await gotoEnd(page);
      s = await st(page);
      eq(s.held.length, 1, 'second page parked');
      eq(cursorReqs(server).length, 1, 'requests while the second page waits');
      await page.click('#xod-more');
      await until(page, () => window.__mock.info().items >= 60);
      eq(cursorReqs(server).length, 2, 'requests after the second press');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('button: pressing twice quickly still asks the server only once', async () => {
    const { ctx, page, server } = await openHome(browser);
    try {
      await gotoEnd(page);
      await page.evaluate(() => { const b = document.getElementById('xod-more'); b.click(); b.click(); b.click(); });
      await until(page, () => window.__mock.info().items >= 40);
      await sleep(500);
      eq(cursorReqs(server).length, 1, 'requests');
    } finally { await ctx.close(); }
  });

  await test('nothing is hidden: every post of both batches is in the page and visible (no hiding at all)', async () => {
    const { ctx, page, errors } = await openHome(browser);
    try {
      await gotoEnd(page);
      await page.click('#xod-more');
      await until(page, () => window.__mock.info().items >= 40);
      await sleep(300);
      const seen = await page.evaluate(async () => {
        const out = new Set();
        const hidden = [];
        const max = document.documentElement.scrollHeight;
        for (let y = 0; y <= max; y += 300) {
          scrollTo(0, y);
          await new Promise((r) => setTimeout(r, 45));
          for (const a of document.querySelectorAll('article[data-pid]')) {
            const cell = a.closest('[data-testid="cellInnerDiv"]') || a;
            if (getComputedStyle(cell).visibility === 'hidden') hidden.push(a.dataset.pid);
            out.add(a.dataset.pid);
          }
        }
        return { pids: [...out], hidden, marked: document.querySelectorAll('[data-xod-hide]').length };
      });
      for (const pid of pidsOf(1, 0, 40)) assert(seen.pids.includes(pid), `post ${pid} was never in the page`);
      eq(seen.hidden, [], 'posts with visibility:hidden');
      eq(seen.marked, 0, 'elements marked as hidden by the extension');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  /* ───────── what must keep working: refresh, new posts, tabs ───────── */

  await test('pull-to-refresh: the cursor-less request goes straight through; the old parked request is forgotten', async () => {
    const { ctx, page, server, errors } = await openHome(browser);
    try {
      await gotoEnd(page);
      eq((await st(page)).held.length, 1, 'parked before the refresh');
      const before = server.log.length;
      await page.evaluate(() => window.__mock.refresh('ptr'));
      await until(page, () => window.__mock.info().epoch === 2 && window.__mock.info().items === 20);
      eq(server.log.length, before + 1, 'exactly one new request');
      const last = server.log[server.log.length - 1];
      eq([last.cursor, last.ctx], [null, 'ptr'], 'the refresh request');
      await sleep(300);
      eq((await st(page)).held, [], 'the parked request of the old feed must be gone');
      assert(!(await panelVisible(page)), 'the panel still shows for the old feed');

      // the new feed behaves the same way
      await gotoEnd(page);
      eq((await st(page)).held.length, 1, 'the new feed is parked too');
      eq(cursorReqs(server).length, 0, 'no next-page request reached the server');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('refresh while a page is parked and X does NOT cancel its old request: the button releases the NEW feed\'s page and forgets the stale one', async () => {
    const { ctx, page, server, errors } = await openHome(browser, { query: '?keepold=1' });
    try {
      await gotoEnd(page);
      const old = (await st(page)).held;
      eq(old.length, 1, 'parked before the refresh');
      await page.evaluate(() => window.__mock.refresh('ptr'));
      await until(page, () => window.__mock.info().epoch === 2 && window.__mock.info().items === 20);
      await sleep(300);
      assert(!(await panelVisible(page)), 'panel while the new feed is at its top');
      eq(cursorReqs(server).length, 0, 'requests so far');

      await gotoEnd(page);                                       // the new feed asks for its own next page
      await until(page, () => window.__xod.state().held.length === 2);
      assert(await panelVisible(page), 'panel at the end of the new feed');
      await page.click('#xod-more');
      await until(page, () => window.__mock.info().items >= 40);
      const reqs = cursorReqs(server);
      eq(reqs.length, 1, 'requests after the press');
      eq(FeedGen.parseCursor(reqs[0].cursor).epoch, 2, 'the released request belongs to the NEW feed');
      await sleep(300);
      const s = await st(page);
      eq(s.held.filter((e) => e.id === old[0].id), [], 'the stale request is forgotten');
      assert(s.stats.dropped >= 1, `dropped should be counted: ${JSON.stringify(s.stats)}`);
      eq(cursorReqs(server).length, 1, 'the stale request must never be sent');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('only the old request exists after a refresh (X will not ask again, it still thinks it is loading): the button releases it, nothing is stuck', async () => {
    const { ctx, page, server, errors } = await openHome(browser, { query: '?keepold=1&autoload=0' });
    try {
      await page.evaluate(() => window.__mock.loadMore());
      await until(page, () => window.__xod.state().held.length === 1);
      await page.evaluate(() => window.__mock.refresh('ptr'));
      await until(page, () => window.__mock.info().epoch === 2 && window.__mock.info().items === 20);
      await sleep(300);
      eq((await st(page)).held.length, 1, 'the old request is the only one waiting');
      await page.evaluate(() => window.__xod.release());
      await until(page, () => window.__xod.state().stats.released === 1);
      await sleep(300);
      eq(cursorReqs(server).length, 1, 'requests');
      eq(FeedGen.parseCursor(cursorReqs(server)[0].cursor).epoch, 1, 'it is the old feed\'s request, sent because nothing newer exists');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('reloading one timeline never touches the other timeline\'s waiting request', async () => {
    const { ctx, page, server, errors } = await openHome(browser, { query: '?keepold=1' });
    try {
      await gotoEnd(page);                                      // For you: parked
      await page.click('.tabs [data-op="HomeLatestTimeline"]');
      await until(page, () => window.__mock.info().op === 'HomeLatestTimeline' && window.__mock.info().items === 20);
      await gotoEnd(page);                                      // Following: parked
      eq((await st(page)).held.map((e) => e.op).sort(), ['HomeLatestTimeline', 'HomeTimeline'], 'both parked');
      await page.evaluate(() => window.__mock.refresh('ptr'));  // reload Following
      await until(page, () => window.__mock.info().epoch === 102 && window.__mock.info().items === 20);
      await gotoEnd(page);
      await until(page, () => window.__xod.state().held.filter((e) => e.op === 'HomeLatestTimeline').length === 2);
      await page.click('#xod-more');
      await until(page, () => window.__mock.info().items >= 40);
      const reqs = cursorReqs(server);
      eq(reqs.map((r) => r.op), ['HomeLatestTimeline'], 'only a Following page was requested');
      eq(FeedGen.parseCursor(reqs[0].cursor).epoch, 102, 'it belongs to the new Following feed');
      await sleep(300);
      eq((await st(page)).held.map((e) => e.op), ['HomeTimeline'], 'the For-you request keeps waiting');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('"N new posts" (Top cursor) is never parked, it is not a next page', async () => {
    const { ctx, page, server, errors } = await openHome(browser);
    try {
      await page.evaluate(() => window.__mock.pollNew());
      await until(page, () => window.__mock.info().items === 23);
      const last = server.log[server.log.length - 1];
      assert(last.cursor && last.cursor.startsWith('DAACT_'), `the poll should carry a Top cursor: ${last.cursor}`);
      eq(last.status, 200, 'status');
      eq((await st(page)).held, [], 'parked requests');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('Following tab: its first page passes, its next page is parked on its own, the button serves the tab on screen', async () => {
    const { ctx, page, server, errors } = await openHome(browser);
    try {
      await gotoEnd(page);
      eq((await st(page)).held.map((e) => e.op), ['HomeTimeline'], 'For you is parked');
      await page.click('.tabs [data-op="HomeLatestTimeline"]');
      await until(page, () => window.__mock.info().op === 'HomeLatestTimeline' && window.__mock.info().items === 20);
      const first = server.log[server.log.length - 1];
      eq([first.op, first.cursor], ['HomeLatestTimeline', null], 'the Following first page went straight through');
      await sleep(400);
      let s = await st(page);
      eq(s.activeOp, 'HomeLatestTimeline', 'the timeline on screen, as the extension sees it');
      assert(!(await panelVisible(page)), 'the For-you request must not raise the panel on the Following tab');

      await gotoEnd(page);
      s = await st(page);
      eq(s.held.map((e) => e.op).sort(), ['HomeLatestTimeline', 'HomeTimeline'], 'both timelines are parked');
      assert(await panelVisible(page), 'panel for Following');
      await page.click('#xod-more');
      await until(page, () => window.__mock.info().items >= 40);
      eq(cursorReqs(server).map((r) => r.op), ['HomeLatestTimeline'], 'only the Following page was requested');
      eq((await st(page)).held.map((e) => e.op), ['HomeTimeline'], 'For you is still waiting');

      // back on For you: its page is still waiting, the same button serves it
      await page.click('.tabs [data-op="HomeTimeline"]');
      await sleep(500);
      await gotoEnd(page);
      assert(await panelVisible(page), 'panel for For you');
      await page.click('#xod-more');
      await until(page, () => window.__mock.info().op === 'HomeTimeline' && window.__mock.info().items >= 40);
      eq(cursorReqs(server).map((r) => r.op), ['HomeLatestTimeline', 'HomeTimeline'], 'then the For-you page');
      eq((await st(page)).held, [], 'nothing left parked');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('GET variant (Following sends ?variables=...): parsed and parked the same way', async () => {
    const { ctx, page, server, errors } = await openHome(browser, { query: '?get=1' });
    try {
      await page.click('.tabs [data-op="HomeLatestTimeline"]');
      await until(page, () => window.__mock.info().op === 'HomeLatestTimeline' && window.__mock.info().items === 20);
      eq(server.log[server.log.length - 1].method, 'GET', 'first page method');
      await gotoEnd(page);
      const s = await st(page);
      eq(s.held.map((e) => e.op), ['HomeLatestTimeline'], 'parked');
      eq(cursorReqs(server).length, 0, 'next-page requests that reached the server');
      await page.click('#xod-more');
      await until(page, () => window.__mock.info().items >= 40);
      const r = cursorReqs(server);
      eq(r.length, 1, 'requests after the press');
      eq(r[0].method, 'GET', 'method of the released request');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('fetch variant (the app uses fetch, not XHR): parked, released, and cancelled by an AbortController', async () => {
    const { ctx, page, server, errors } = await openHome(browser, { query: '?net=fetch' });
    try {
      await gotoEnd(page);
      eq((await st(page)).held.length, 1, 'parked');
      eq(cursorReqs(server).length, 0, 'requests while parked');
      await page.click('#xod-more');
      await until(page, () => window.__mock.info().items >= 40);
      eq(cursorReqs(server).length, 1, 'requests after the press');

      // a refresh aborts the pending fetch: the parked entry must disappear
      await gotoEnd(page);
      eq((await st(page)).held.length, 1, 'parked again');
      await page.evaluate(() => window.__mock.refresh('ptr'));
      await until(page, () => window.__mock.info().epoch === 2 && window.__mock.info().items === 20);
      await sleep(300);
      eq((await st(page)).held, [], 'the aborted fetch was forgotten');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  /* ───────── things that go wrong ───────── */

  await test('a failed page: X shows its own Retry and that retry goes straight through; afterwards pages are parked again', async () => {
    const { ctx, page, server, errors } = await openHome(browser);
    try {
      server.failNext = 1;
      await gotoEnd(page);
      await page.click('#xod-more');
      await until(page, () => window.__mock.info().failed === true);
      eq(cursorReqs(server).map((r) => r.status), [500], 'the released request was answered with an error');
      await sleep(200);
      eq((await st(page)).chip, 'failed', 'chip state');
      await page.click('[data-testid="retry"]');
      await until(page, () => window.__mock.info().items >= 40);
      eq(cursorReqs(server).map((r) => r.status), [500, 200], 'the retry reached the server at once');
      eq((await st(page)).held, [], 'nothing parked');

      // the free pass is used up
      await gotoEnd(page);
      eq((await st(page)).held.length, 1, 'parked again after the retry');
      eq(cursorReqs(server).length, 2, 'no extra request');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('a parked request that X cancels itself is forgotten (and X asking again is parked again); nothing is ever sent', async () => {
    const { ctx, page, server, errors } = await openHome(browser);
    try {
      await gotoEnd(page);
      const first = (await st(page)).held;
      eq(first.length, 1, 'parked');
      await page.evaluate(() => window.__mock.abortPending());
      await until(page, (id) => !window.__xod.state().held.some((e) => e.id === id), first[0].id);
      const s = await st(page);
      assert(s.stats.dropped >= 1, `the cancelled request should be counted as dropped: ${JSON.stringify(s.stats)}`);
      // the app notices it has nothing loading and asks for the next page again: that new request is parked as well
      await until(page, () => window.__xod.state().held.length === 1);
      assert(await panelVisible(page), 'panel for the new request');
      eq(cursorReqs(server).length, 0, 'requests that reached the server');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('the panel goes away when the parked request disappears and X does not ask again', async () => {
    const { ctx, page, server, errors } = await openHome(browser, { query: '?autoload=0' });
    try {
      // with autoload=0 the page asks only when told to: ask once, park, then cancel
      await page.evaluate(() => window.__mock.scrollToEnd());
      await page.evaluate(() => window.__mock.loadMore());
      await until(page, () => window.__xod.state().held.length === 1);
      await gotoEnd(page);
      await untilPanel(page, true);
      await page.evaluate(() => window.__mock.abortPending());
      await until(page, () => window.__xod.state().held.length === 0);
      await untilPanel(page, false);
      eq(cursorReqs(server).length, 0, 'requests that reached the server');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('unusual requests fail open: other operations, unreadable bodies and refresh-style requests are never parked', async () => {
    const { ctx, page, server, errors } = await openHome(browser);
    try {
      // 1. another GraphQL operation, even with a cursor-like field
      const r1 = await page.evaluate(() => new Promise((res) => {
        const x = new XMLHttpRequest();
        x.open('POST', 'https://x.com/i/api/graphql/abc/TweetDetail');
        x.onloadend = () => res(x.status);
        x.send(JSON.stringify({ variables: { cursor: 'DAACxxxxxxxxxxxx' } }));
      }));
      eq(r1, 200, 'TweetDetail');
      // 2. a Home request whose body is not JSON
      const r2 = await page.evaluate(() => new Promise((res) => {
        const x = new XMLHttpRequest();
        x.open('POST', 'https://x.com/i/api/graphql/abc/HomeTimeline');
        x.onloadend = () => res(x.status);
        x.send('variables=this-is-not-json');
      }));
      eq(r2, 200, 'unreadable body');
      // 3. an unknown cursor in a refresh-style request
      const r3 = await page.evaluate(() => window.__mock.raw('HomeTimeline', 'DAACB_HomeTimeline_9_0_AAAAAAAAAA', 'ptr').then(() => 'ok', (e) => e.message));
      eq(r3, 'ok', 'refresh-style request with an unknown cursor');
      const seen = server.log.map((r) => `${r.op}:${r.cursor ? 'c' : '-'}`);
      assert(seen.includes('TweetDetail:c'), `TweetDetail did not reach the server: ${seen}`);
      assert(seen.filter((x) => x === 'HomeTimeline:-').length >= 2, `the unreadable request did not reach the server: ${seen}`);
      assert(server.log.some((r) => r.cursor === 'DAACB_HomeTimeline_9_0_AAAAAAAAAA' && r.ctx === 'ptr'), 'the refresh-style request did not reach the server');
      eq((await st(page)).held, [], 'nothing parked');

      // 4. the same unknown cursor as an ordinary next-page request IS parked (it is what a missed reply looks like)
      const p = page.evaluate(() => window.__mock.raw('HomeTimeline', 'DAACB_HomeTimeline_9_0_AAAAAAAAAAAA', 'launch').then(() => 'ok', (e) => e.message));
      await sleep(500);
      const s = await st(page);
      eq(s.held.map((e) => e.why), ['unknown'], 'parked as an unknown next-page cursor');
      assert(!server.log.some((r) => r.cursor === 'DAACB_HomeTimeline_9_0_AAAAAAAAAAAA'), 'it must not have reached the server');
      await page.evaluate(() => window.__xod.release());
      eq(await p, 'ok', 'released request resolved');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('XHR keeps its normal behaviour for everything else (events, abort, status)', async () => {
    const { ctx, page, errors } = await openHome(browser);
    try {
      const out = await page.evaluate(() => new Promise((res) => {
        const log = [];
        const x = new XMLHttpRequest();
        x.open('POST', 'https://x.com/i/api/graphql/abc/UserTweets');
        x.onreadystatechange = () => log.push(`rs${x.readyState}`);
        x.onload = () => { log.push(`load${x.status}`); };
        x.onloadend = () => {
          const y = new XMLHttpRequest();
          y.open('GET', 'https://x.com/i/api/graphql/abc/Other?v=1');
          y.onabort = () => { log.push('abort'); res(log); };
          y.send();
          y.abort();
        };
        x.send('{}');
      }));
      eq(out, ['rs2', 'rs3', 'rs4', 'load200', 'abort'], 'event sequence of an ordinary request and an aborted one');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('hook injected twice (e.g. the extension reloaded): still exactly one parked request and one release', async () => {
    const { ctx, page, server } = await openHome(browser);
    try {
      await page.addScriptTag({ content: HOOK });
      await gotoEnd(page);
      eq((await st(page)).held.length, 1, 'parked once');
      await page.click('#xod-more');
      await until(page, () => window.__mock.info().items >= 40);
      eq(cursorReqs(server).length, 1, 'requests');
    } finally { await ctx.close(); }
  });

  await test('hook installed late (X had already sent its first request): the next page is still parked', async () => {
    const { ctx, page, server, errors } = await openHome(browser, { hookLate: true });
    try {
      await gotoEnd(page);
      const s = await st(page);
      eq(s.held.map((e) => e.why), ['unknown'], 'parked even though the hook never saw the cursor');
      eq(cursorReqs(server).length, 0, 'requests that reached the server');
      assert(s.stats && s.stats.late >= 1, `the diagnostics should report a request made before the hook: ${JSON.stringify(s.stats)}`);
      await page.click('#xod-more');
      await until(page, () => window.__mock.info().items >= 40);
      // from now on the cursors come from replies the hook has seen
      await gotoEnd(page);
      eq((await st(page)).held.map((e) => e.why), ['bottom'], 'recognised by cursor now');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('content script installed after the page loaded (not at document_start) works the same', async () => {
    const { ctx, page, server } = await openHome(browser, { lateContent: true });
    try {
      await gotoEnd(page);
      eq((await st(page)).held.length, 1, 'parked');
      eq(cursorReqs(server).length, 0, 'requests');
      assert(await panelVisible(page), 'panel');
    } finally { await ctx.close(); }
  });

  await test('hook missing: the chip warns after a moment, X keeps working normally', async () => {
    const { ctx, page, server, errors } = await openHome(browser, { noHook: true, testOpts: { graceMs: 600 } });
    try {
      await sleep(1300);
      const s = await st(page);
      eq(s.chip, 'broken', 'chip state');
      assert((await page.textContent('#xod-count')).includes('⚠'), 'warning sign');
      for (let k = 0; k < 4; k++) { await page.evaluate(() => window.__mock.scrollToEnd()); await sleep(350); }
      assert(cursorReqs(server).length >= 2, 'pages must load freely when the hook is missing');
      assert(!(await panelVisible(page)), 'no panel without a hook');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('hook alive but X sends no timeline request at all: the chip says nothing was intercepted', async () => {
    const { ctx, page, errors } = await openHome(browser, { query: '?start=0', noWait: true, testOpts: { silentMs: 900 } });
    try {
      eq((await st(page)).chip, 'on', 'chip right after the start');
      await sleep(1700);
      eq((await st(page)).chip, 'silent', 'chip state after a while');
      assert((await page.textContent('#xod-count')).includes('⚠'), 'warning sign');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('no false alarm: once X\'s first page went through the hook, the chip never claims "nothing intercepted"', async () => {
    const { ctx, page, errors } = await openHome(browser, { testOpts: { silentMs: 900 } });
    try {
      await sleep(2000);                                // well past the "silent" deadline, the user just reads
      const s = await st(page);
      eq(s.chip, 'on', 'chip state');
      assert(s.stats.seen >= 1, `the page should know the hook saw X's first request: ${JSON.stringify(s.stats)}`);
      assert(!(await page.textContent('#xod-count')).includes('⚠'), 'warning sign on a working setup');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  /* ───────── finding the timeline on screen, and never leaving the reader stuck ───────── */

  await test('a pinned list (third tab) on screen: no panel for the parked For-you page; back on For you the panel returns', async () => {
    const { ctx, page, server, errors } = await openHome(browser, { query: '?tabs=3' });
    try {
      await gotoEnd(page);
      eq((await st(page)).held.map((e) => e.op), ['HomeTimeline'], 'For you is parked');
      assert(await panelVisible(page), 'panel on For you');
      await page.click('.tabs [data-op="List"]');
      await sleep(500);
      const s = await st(page);
      eq(s.activeOp, 'other', 'a further tab is "other"');
      assert(!(await panelVisible(page)), 'no panel on a list');
      eq(s.chip, 'on', 'the chip must not claim that something is waiting');
      await page.click('.tabs [data-op="HomeTimeline"]');
      await sleep(500);
      await gotoEnd(page);
      assert(await panelVisible(page), 'panel again on For you');
      eq(cursorReqs(server).length, 0, 'nothing reached the server meanwhile');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('tab strip in unfamiliar markup (outside <main>): still read; a third tab there is not guessed to be a list', async () => {
    const { ctx, page, errors } = await openHome(browser, { query: '?tabloc=body&tabs=3' });
    try {
      eq((await st(page)).activeOp, 'HomeTimeline', 'For you, found outside <main>');
      await page.click('.tabs [data-op="HomeLatestTimeline"]');
      await until(page, () => window.__mock.info().op === 'HomeLatestTimeline' && window.__mock.info().items === 20);
      await sleep(300);
      eq((await st(page)).activeOp, 'HomeLatestTimeline', 'Following');
      await page.click('.tabs [data-op="List"]');
      await sleep(300);
      eq((await st(page)).activeOp, null, 'unknown markup: no guess for a third tab');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('no tab strip to read (as on the phone): any parked request counts and the button serves the newest one', async () => {
    const { ctx, page, server, errors } = await openHome(browser, { query: '?tabloc=none' });
    try {
      eq((await st(page)).activeOp, null, 'nothing to read');
      await gotoEnd(page);
      eq((await st(page)).held.map((e) => e.op), ['HomeTimeline'], 'For you is parked');
      assert(await panelVisible(page), 'panel without a tab strip');
      await page.click('.tabs [data-op="HomeLatestTimeline"]');
      await until(page, () => window.__mock.info().op === 'HomeLatestTimeline' && window.__mock.info().items === 20);
      await gotoEnd(page);
      eq((await st(page)).held.map((e) => e.op).sort(), ['HomeLatestTimeline', 'HomeTimeline'], 'both timelines are parked');
      assert(await panelVisible(page), 'panel');
      await page.click('#xod-more');
      await until(page, () => window.__mock.info().items >= 40);
      eq(cursorReqs(server).map((r) => r.op), ['HomeLatestTimeline'], 'the newest one (the tab being read) was served');
      eq((await st(page)).held.map((e) => e.op), ['HomeTimeline'], 'the other one is still waiting');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('hook file run in the extension\'s own world (a browser that ignores "world": "MAIN"): it patches nothing and never says "ready"', async () => {
    const { ctx, page, server, errors } = await openHome(browser, { extWorldHook: true, noHook: true, testOpts: { graceMs: 600 } });
    try {
      const probe = await page.evaluate(() => ({
        flag: !!window.__xodHook,
        xhrNative: /\[native code\]/.test(Function.prototype.toString.call(XMLHttpRequest.prototype.open)),
        fetchNative: /\[native code\]/.test(Function.prototype.toString.call(window.fetch)),
      }));
      eq(probe, { flag: false, xhrNative: true, fetchNative: true }, 'the hook must not patch anything there');
      await sleep(1300);
      eq((await st(page)).chip, 'broken', 'no hook answered, so the chip warns');
      for (let k = 0; k < 4; k++) { await page.evaluate(() => window.__mock.scrollToEnd()); await sleep(350); }
      assert(cursorReqs(server).length >= 2, 'X must keep loading pages freely');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('safety valve: a page is parked but the page structure is gone (X changed its markup): after a while everything flows, nothing stays stuck; when the markup returns, parking resumes', async () => {
    const { ctx, page, server, errors } = await openHome(browser, { testOpts: { mainMissingMs: 800 } });
    try {
      await gotoEnd(page);
      eq((await st(page)).held.length, 1, 'parked');
      assert(await panelVisible(page), 'panel');
      await page.evaluate(() => {                       // X "redesigns": no <main>, no primary column
        const m = document.querySelector('main[role="main"]');
        const d = document.createElement('div');
        d.id = 'main-gone';
        while (m.firstChild) d.appendChild(m.firstChild);
        d.firstElementChild.removeAttribute('data-testid');
        m.replaceWith(d);
      });
      await until(page, () => window.__xod.state().failOpen === true, null, 5000);
      await until(page, () => window.__xod.state().held.length === 0, null, 3000);
      await until(page, () => window.__mock.info().items >= 40, null, 4000);
      eq(cursorReqs(server).length, 1, 'X received its page exactly once');
      assert(!(await panelVisible(page)), 'no panel without a place for it');
      assert((await page.evaluate(() => window.__xod.diag())).includes('FAIL-OPEN'), 'the diagnostics say so');

      await page.evaluate(() => {                       // the markup comes back
        const d = document.getElementById('main-gone');
        const m = document.createElement('main');
        m.setAttribute('role', 'main');
        while (d.firstChild) m.appendChild(d.firstChild);
        m.firstElementChild.setAttribute('data-testid', 'primaryColumn');
        d.replaceWith(m);
      });
      await until(page, () => window.__xod.state().failOpen === false, null, 4000);
      await gotoEnd(page);
      eq((await st(page)).held.length, 1, 'parked again once the interface can attach');
      assert(await panelVisible(page), 'panel is back');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  for (const net of ['xhr', 'fetch']) {
    await test(`other extensions that wrap ${net === 'xhr' ? 'XMLHttpRequest' : 'fetch'} too (one before, one after this one): still parked, still released, their wrappers keep running`, async () => {
      const { ctx, page, server, errors } = await openHome(browser, { foreign: true, query: `?net=${net}` });
      try {
        const calls = (what) => page.evaluate((w) => window.__foreign.filter((x) => x === w).length, what);
        const kind = net === 'xhr' ? 'send' : 'fetch';
        const firstOuter = await calls(`outer:${kind}`);
        const firstInner = await calls(`inner:${kind}`);
        assert(firstOuter >= 1 && firstOuter === firstInner, `the first page must pass through both wrappers (${firstOuter}/${firstInner})`);
        await gotoEnd(page);
        eq((await st(page)).held.length, 1, 'the next page is parked');
        eq(cursorReqs(server).length, 0, 'the server must not be asked');
        eq([await calls(`outer:${kind}`), await calls(`inner:${kind}`)], [firstOuter + 1, firstInner], 'the outer wrapper saw the call, the inner one only gets what is really sent');
        await page.click('#xod-more');
        await until(page, () => window.__mock.info().items >= 40);
        eq(cursorReqs(server).length, 1, 'requests after the press');
        eq([await calls(`outer:${kind}`), await calls(`inner:${kind}`)], [firstOuter + 1, firstInner + 1], 'after the release both wrappers have seen it');
        noErrors(errors);
      } finally { await ctx.close(); }
    });
  }

  await test('the button is not re-armed by an unrelated state message that arrives before the hook answered the press', async () => {
    const { ctx, page, server, errors } = await openHome(browser);
    try {
      await gotoEnd(page);
      await page.evaluate(() => {
        window.__seen = [];
        window.addEventListener('message', (ev) => {
          const d = ev.data;
          if (d && d.__xod === 'xod-1' && d.from === 'hook' && d.type === 'state') window.__seen.push({ ack: d.ack, synthetic: !!d.synthetic, pressed: window.__xod.state().pressed });
        });
      });
      await page.evaluate(() => {
        window.__xod.release();
        // an old-looking state message (it does not acknowledge the press) slips in before the hook's own answer
        window.postMessage({ __xod: 'xod-1', from: 'hook', type: 'state', synthetic: true, ack: 0, held: [{ id: 99, op: 'HomeTimeline', why: 'bottom', cursor: '', age: 0 }], inflight: 0, stats: { seen: 5 } }, location.origin);
      });
      await sleep(400);
      const seen = await page.evaluate(() => window.__seen);
      const fake = seen.find((x) => x.synthetic);
      const real = seen.find((x) => !x.synthetic && x.ack >= 1);
      assert(fake && real, `both state messages should have been seen: ${JSON.stringify(seen)}`);
      eq(fake.pressed, true, 'pressed right after the unrelated message');
      eq(real.pressed, false, 'pressed after the hook acknowledged the press');
      eq(cursorReqs(server).length, 1, 'requests');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  /* ───────── never leaving the reader stuck, part 2: a dead interface, requests without an end, odd tab strips ───────── */

  await test('interface gone (extension updated or disabled while a page is parked): the hook asks, hears nothing, lets the page through once and parks nothing more; a live interface is never mistaken for a dead one', async () => {
    const { ctx, page, server, errors } = await openHome(browser, { testOpts: { uiSilentMs: 1500, watchMs: 150 } });
    try {
      await page.evaluate(() => {
        window.__msgs = [];
        window.addEventListener('message', (ev) => {
          const d = ev.data;
          if (d && d.__xod === 'xod-1') window.__msgs.push({ from: d.from, type: d.type, gone: d.gone });
        });
      });
      await gotoEnd(page);
      eq((await st(page)).held.length, 1, 'parked');
      // a live interface answers every ping at once, so a wait longer than the silence limit changes nothing
      await sleep(2600);
      eq((await st(page)).held.length, 1, 'still parked after a long wait with a live interface');
      eq(cursorReqs(server).length, 0, 'the server was not asked');
      const seen = await page.evaluate(() => ({
        pings: window.__msgs.filter((m) => m.from === 'hook' && m.type === 'ping').length,
        pongs: window.__msgs.filter((m) => m.from === 'ui' && m.type === 'pong').length,
      }));
      assert(seen.pings >= 3 && seen.pongs >= 3, `the hook should ask and the interface answer: ${JSON.stringify(seen)}`);

      await page.evaluate(() => window.__xod.kill());            // as if the extension had been disabled: nobody answers any more
      await until(page, () => window.__mock.info().items >= 40, null, 6000);
      eq(cursorReqs(server).length, 1, 'X received its page exactly once');
      assert(await page.evaluate(() => window.__msgs.some((m) => m.from === 'hook' && m.type === 'state' && m.gone === true)), 'the hook reports that the interface is gone');

      // nothing is parked any more: X loads pages by itself, as without the extension
      for (let k = 0; k < 4; k++) { await page.evaluate(() => window.__mock.scrollToEnd()); await sleep(450); }
      assert(cursorReqs(server).length >= 2, `X must be free to keep loading (${cursorReqs(server).length} requests)`);

      // the interface speaks again (here: a message, as the dead one cannot): the hook takes notice
      const before = await page.evaluate(() => window.__msgs.length);
      await page.evaluate(() => window.postMessage({ __xod: 'xod-1', from: 'ui', type: 'pong' }, location.origin));
      await until(page, (n) => window.__msgs.slice(n).some((m) => m.from === 'hook' && m.type === 'state' && m.gone === false), before, 3000);
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('no interface at all (the content script never ran): nothing is parked, X loads its pages by itself', async () => {
    const { ctx, page, server, errors } = await openHome(browser, { noUi: true });
    try {
      for (let k = 0; k < 4; k++) { await page.evaluate(() => window.__mock.scrollToEnd()); await sleep(450); }
      assert(cursorReqs(server).length >= 2, `X must load pages freely (${cursorReqs(server).length} requests)`);
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('a released request that never ends (stuck connection): the button is not blocked for good, and the reply still lands when it comes', async () => {
    const { ctx, page, server, errors } = await openHome(browser, { testOpts: { inflightMaxMs: 900, watchMs: 150 } });
    try {
      await gotoEnd(page);
      eq((await st(page)).held.length, 1, 'parked');
      server.latency = 3500;                                      // the reply will take very long
      await page.click('#xod-more');
      await until(page, () => window.__xod.state().inflight === 1, null, 3000);
      eq((await st(page)).chip, 'loading', 'loading while the request is out');
      await until(page, () => window.__xod.state().inflight === 0, null, 3000);   // given up waiting for an end
      const s = await st(page);
      eq(s.chip, 'on', 'the chip no longer says loading');
      eq(s.pressed, false, 'the button is free again');
      await until(page, () => window.__mock.info().items >= 40, null, 6000);      // X still gets its page when the server answers
      eq(cursorReqs(server).length, 1, 'requests');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('a cursor the hook has never seen is parked on purpose ("unknown"), and the button releases it', async () => {
    const { ctx, page, server, errors } = await openHome(browser, { query: '?autoload=0' });
    try {
      await page.evaluate(() => {
        const x = new XMLHttpRequest();
        x.open('POST', '/i/api/graphql/zzz/HomeTimeline');
        x.setRequestHeader('content-type', 'application/json');
        x.send(JSON.stringify({ variables: { cursor: 'never-seen-before', count: 20, requestContext: 'launch' } }));
      });
      await until(page, () => window.__xod.state().held.length === 1, null, 3000);
      const s = await st(page);
      eq([s.held[0].op, s.held[0].why], ['HomeTimeline', 'unknown'], 'parked as unknown');
      eq(cursorReqs(server).length, 0, 'not sent');
      await page.evaluate(() => window.__xod.release());
      await until(page, () => window.__xod.state().stats.released === 1, null, 3000);
      await sleep(300);
      eq(cursorReqs(server).length, 1, 'the button sent it');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('X re-opens an XMLHttpRequest that is still loading (the browser ends it silently): the button is free again at once', async () => {
    const { ctx, page, server, errors } = await openHome(browser, { query: '?autoload=0' });
    try {
      await page.evaluate(() => {
        const x = new XMLHttpRequest();
        window.__x1 = x;
        x.open('POST', '/i/api/graphql/zzz/HomeTimeline');
        x.setRequestHeader('content-type', 'application/json');
        x.send(JSON.stringify({ variables: { cursor: 'never-seen-before', count: 20, requestContext: 'launch' } }));
      });
      await until(page, () => window.__xod.state().held.length === 1, null, 3000);
      server.latency = 1500;
      await page.evaluate(() => window.__xod.release());
      await until(page, () => window.__xod.state().inflight === 1, null, 3000);
      await page.evaluate(() => { window.__x1.open('GET', '/i/api/something-else'); });      // X re-uses the object
      await until(page, () => window.__xod.state().inflight === 0, null, 2000);
      eq((await st(page)).pressed, false, 'the button is free');
      await sleep(1700);                                          // let the abandoned request end on the server's side
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('an XMLHttpRequest object that X re-uses for several timeline requests: each reply is read once, not once more every time', async () => {
    const { ctx, page, errors } = await openHome(browser, { query: '?autoload=0' });
    try {
      const run = () => page.evaluate(() => new Promise((resolve) => {
        const x = window.__reused || (window.__reused = new XMLHttpRequest());
        x.onload = () => resolve(true);
        x.open('POST', '/i/api/graphql/zzz/HomeLatestTimeline');
        x.setRequestHeader('content-type', 'application/json');
        x.send(JSON.stringify({ variables: { count: 20, requestContext: 'launch' } }));
      }));
      const reads = async () => {
        await page.evaluate(() => {
          window.__log = null;
          window.addEventListener('message', function once(ev) {
            const d = ev.data;
            if (d && d.__xod === 'xod-1' && d.from === 'hook' && d.type === 'log') { window.__log = d; window.removeEventListener('message', once); }
          });
          window.postMessage({ __xod: 'xod-1', from: 'ui', type: 'getlog' }, location.origin);
        });
        await until(page, () => window.__log, null, 2000);
        return page.evaluate(() => window.__log.events.filter((e) => e.k === 'cursors').length);
      };
      const base = await reads();
      await run(); await run(); await run();
      eq((await reads()) - base, 3, 'one reading per reply (a re-used object must not collect more listeners each time)');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('tab strip in the opposite order (X changed it): a parked request is still shown, and the button releases it', async () => {
    const { ctx, page, server, errors } = await openHome(browser, { query: '?tabswap=1' });
    try {
      eq((await st(page)).activeOp, 'HomeLatestTimeline', 'read in the usual order, the strip names the other timeline');
      await gotoEnd(page);
      eq((await st(page)).held.map((e) => e.op), ['HomeTimeline'], 'For you is parked');
      assert(await panelVisible(page), 'the panel must appear although the strip names the other timeline');
      eq((await st(page)).chip, 'waiting', 'chip');
      await page.click('#xod-more');
      await until(page, () => window.__mock.info().items >= 40);
      eq(cursorReqs(server).map((r) => r.op), ['HomeTimeline'], 'the right timeline was served');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('forged or damaged messages from the page cannot break the interface or the diagnostics', async () => {
    const { ctx, page, errors } = await openHome(browser);
    try {
      await page.evaluate(() => {
        const send = (m) => window.postMessage({ __xod: 'xod-1', from: 'hook', ...m }, location.origin);
        send({ type: 'log' });
        send({ type: 'log', cursors: 5, ops: [1, [2], 'x'], events: [null, 7, { k: 'req' }], held: 'x', stats: 'y', gone: 'yes' });
        send({ type: 'state', held: [null, 5, 'x', { op: 'HomeTimeline' }], inflight: 'many', stats: 7, ack: 'a' });
        send({ type: 'done', ok: 'maybe' });
        send({ type: 'nonsense' });
      });
      await sleep(300);
      const text = await page.evaluate(() => window.__xod.diag());
      assert(text.includes('OnDemand for X'), `the diagnostics must stay readable:\n${text}`);
      await page.evaluate(() => window.__xod.tick());
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  /* ───────── on / off ───────── */

  await test('switching off: the parked page is released at once; nothing is parked while off; on again parks again', async () => {
    const { ctx, page, server, errors } = await openHome(browser);
    try {
      await gotoEnd(page);
      eq((await st(page)).held.length, 1, 'parked');
      await page.evaluate(() => window.__xod.set({ enabled: false }));
      await until(page, () => window.__mock.info().items >= 40);
      eq(cursorReqs(server).length, 1, 'the parked page was delivered');
      eq((await st(page)).chip, 'off', 'chip state');
      await untilPanel(page, false);

      await page.evaluate(() => window.__xod.set({ enabled: true }));
      await sleep(300);
      await gotoEnd(page);
      eq((await st(page)).held.length, 1, 'parked again after switching on');
      eq(cursorReqs(server).length, 1, 'requests');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('saved as off: pages flow freely like on stock X', async () => {
    const { ctx, page, server } = await openHome(browser, { settings: { enabled: false } });
    try {
      eq((await st(page)).chip, 'off', 'chip state');
      for (let k = 0; k < 6; k++) { await page.evaluate(() => window.__mock.scrollToEnd()); await sleep(350); }
      assert(cursorReqs(server).length >= 3, `pages should load freely, saw ${cursorReqs(server).length}`);
      eq((await st(page)).held, [], 'parked requests');
    } finally { await ctx.close(); }
  });

  await test('settings sheet: the switch turns it off and on, the choice survives a reload', async () => {
    const { ctx, page, errors } = await openHome(browser);
    try {
      await page.click('#xod-gear');
      eq(await page.getAttribute('#xod-switch', 'aria-checked'), 'true', 'switch at the start');
      await page.click('#xod-switch');
      await sleep(200);
      eq(await page.getAttribute('#xod-switch', 'aria-checked'), 'false', 'switch after the click');
      eq(JSON.parse(await page.evaluate(() => localStorage.getItem('xod-settings'))).enabled, false, 'saved');
      eq((await st(page)).chip, 'off', 'chip');
      await page.reload({ waitUntil: 'load' });
      await page.waitForFunction(() => window.__xod && window.__xod.state().ready, null, { timeout: 8000 });
      await sleep(300);
      eq((await st(page)).chip, 'off', 'still off after the reload');
      await page.click('#xod-gear');
      await page.click('#xod-switch');
      await sleep(200);
      eq((await st(page)).chip, 'on', 'on again');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  /* ───────── words, theme, diagnostics ───────── */

  await test('language: Arabic (RTL) and English on request; follows X\'s theme', async () => {
    const { ctx, page } = await openHome(browser, { settings: { lang: 'ar' }, query: '?theme=dark' });
    try {
      eq(await page.getAttribute('#xod-root', 'dir'), 'rtl', 'direction');
      eq(await page.textContent('#xod-count'), 'مفعّلة', 'chip text (Arabic)');
      await gotoEnd(page);
      eq(await page.textContent('#xod-gate .xod-title'), 'خلصت الدفعة', 'Arabic title');
      eq(await page.textContent('#xod-more'), 'جيب دفعة جديدة', 'Arabic button');
      assert((await page.textContent('#xod-gate .xod-hint')).includes('تويتر ما أرسل لك شي زيادة'), 'Arabic hint');
      assert(await page.evaluate(() => document.getElementById('xod-root').classList.contains('xod-dark')), 'dark theme not detected');
      await page.click('#xod-gate-settings');
      await page.selectOption('#xod-lang', 'en');
      await sleep(200);
      eq(await page.getAttribute('#xod-root', 'dir'), 'ltr', 'direction after switching');
      eq(await page.textContent('#xod-gate .xod-title'), 'Batch finished', 'English title');
      eq(await page.textContent('#xod-more'), 'Load a new batch', 'English button');
      await page.evaluate(() => window.__mock.setTheme('light'));
      await page.evaluate(() => window.__xod.tick());
      assert(!(await page.evaluate(() => document.getElementById('xod-root').classList.contains('xod-dark'))), 'light theme not detected');
      await page.evaluate(() => window.__mock.setTheme('dim'));
      await page.evaluate(() => window.__xod.tick());
      assert(await page.evaluate(() => document.getElementById('xod-root').classList.contains('xod-dark')), 'dim theme not detected as dark');
    } finally { await ctx.close(); }
  });

  await test('languages: each one shows its own texts, direction and name; nothing is missing, raw or "undefined"', async () => {
    const { ctx, page, errors } = await openHome(browser);
    try {
      await gotoEnd(page);
      assert(await panelVisible(page), 'panel');
      await page.click('#xod-gate-settings');
      const codes = Object.keys(LOCALES);
      assert(codes.length >= 14, `languages: ${codes}`);
      for (const code of codes) {
        const L = LOCALES[code];
        await page.evaluate((c) => window.__xod.set({ lang: c }), code);
        await sleep(120);
        const got = await page.evaluate(() => {
          const txt = (sel) => document.querySelector(sel).textContent;
          return {
            dir: document.getElementById('xod-root').getAttribute('dir'),
            lang: document.getElementById('xod-root').getAttribute('lang'),
            title: txt('#xod-gate .xod-title'), hint: txt('#xod-gate .xod-hint'), more: txt('#xod-more'),
            sheet: txt('#xod-sheet .xod-h'), enabled: txt('#xod-sheet .xod-row:nth-of-type(2) .xod-label'),
            language: txt('#xod-sheet .xod-row:nth-of-type(3) .xod-label'),
            options: [...document.querySelectorAll('#xod-lang option')].map((o) => [o.value, o.textContent]),
            diag: txt('#xod-diag-box summary'), foot: txt('#xod-sheet > .xod-foot'),
            all: document.getElementById('xod-root').textContent,
          };
        });
        eq([got.dir, got.lang], [L._dir, code], `${code}: direction and language attributes`);
        eq([got.title, got.hint, got.more], [L.gateTitle, L.gateHint, L.more], `${code}: panel texts`);
        eq([got.sheet, got.enabled, got.language, got.diag, got.foot], [L.title, L.enabled, L.language, L.diag, L.foot], `${code}: settings texts`);
        eq(got.options, [['auto', L.langAuto], ...codes.map((c) => [c, LOCALES[c]._name])], `${code}: language picker (every language under its own name)`);
        assert(!/undefined|\[object|\bst_[a-z]+\b|\bgateTitle\b/.test(got.all), `${code}: raw or missing text in the interface`);
        for (const state of ['on', 'waiting', 'loading', 'off', 'failed', 'broken', 'silent']) {
          await page.evaluate((x) => window.__xod.previewChip(x), state);
          eq(await page.textContent('#xod-count'), L[`st_${state}`], `${code}: chip text for "${state}"`);
        }
      }
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('language "auto": the language X is shown in, else the browser\'s languages, else English', async () => {
    const cases = [
      { query: '?xlang=fr', locale: 'en-US', want: 'fr', why: 'X is in French' },
      { query: '?xlang=none', locale: 'tr-TR', want: 'tr', why: 'no X language: the browser is Turkish' },
      { query: '?xlang=xx', locale: 'es-MX', want: 'es', why: 'X language unknown: the browser is Spanish' },
      { query: '?xlang=none', locale: 'sv-SE', want: 'en', why: 'nothing supported: English' },
      { query: '?xlang=ar-SA', locale: 'en-US', want: 'ar', why: 'a regional code finds its language' },
      { query: '?xlang=none', locale: 'de-DE', want: 'de', why: 'the browser is German' },
      { query: '?xlang=ja', locale: 'en-US', want: 'ja', why: 'X is in Japanese' },
      { query: '?xlang=zh', locale: 'en-US', want: 'zh-CN', why: 'X writes Simplified Chinese as "zh"' },
      { query: '?xlang=zh-Hant', locale: 'en-US', want: 'zh-TW', why: 'X is in Traditional Chinese' },
      { query: '?xlang=none', locale: 'zh-HK', want: 'zh-TW', why: 'a Hong Kong browser gets Traditional Chinese' },
      { query: '?xlang=pt', locale: 'en-US', want: 'pt-BR', why: 'Portuguese finds the Brazilian texts' },
      { query: '?xlang=none', locale: 'ru-RU', want: 'ru', why: 'the browser is Russian' },
    ];
    for (const c of cases) {
      const { ctx, page, errors } = await openHome(browser, { settings: { lang: 'auto' }, query: c.query, locale: c.locale });
      try {
        eq(await page.evaluate(() => window.__xod.lang()), c.want, c.why);
        eq(await page.getAttribute('#xod-root', 'dir'), LOCALES[c.want]._dir, `${c.why}: direction`);
        noErrors(errors);
      } finally { await ctx.close(); }
    }
  });

  await test('language tags: regional and old codes find our texts (zh-Hant, pt-PT, in, ko_KR, Hans …)', async () => {
    const { ctx, page } = await openHome(browser);
    try {
      const cases = {
        'ar-SA': 'ar', 'AR': 'ar', 'en-GB': 'en', 'de-AT': 'de', 'pt-PT': 'pt-BR', 'pt-br': 'pt-BR', 'pt': 'pt-BR',
        'zh': 'zh-CN', 'zh-CN': 'zh-CN', 'zh-Hans': 'zh-CN', 'zh-Hans-CN': 'zh-CN', 'zh-SG': 'zh-CN',
        'zh-TW': 'zh-TW', 'zh-tw': 'zh-TW', 'zh-HK': 'zh-TW', 'zh-MO': 'zh-TW', 'zh-Hant': 'zh-TW', 'zh-Hant-HK': 'zh-TW',
        'in': 'id', 'id-ID': 'id', 'ko_KR': 'ko', 'th-TH': 'th', 'ja-JP': 'ja', 'ru-UA': 'ru', 'tr': 'tr', 'es-419': 'es', 'fr-CA': 'fr',
        'sv': '', 'hi-IN': '', 'xx': '', '': '', 'undefined': '',
      };
      const got = await page.evaluate((tags) => Object.fromEntries(Object.keys(tags).map((t) => [t, window.__xod.matchLang(t)])), cases);
      eq(got, cases, 'language tag -> our code');
    } finally { await ctx.close(); }
  });

  await test('a saved language that does not exist (or an old settings value) falls back to "auto"', async () => {
    const { ctx, page } = await openHome(browser, { settings: { lang: 'klingon' }, query: '?xlang=fr' });
    try {
      eq((await st(page)).settings.lang, 'auto', 'sanitised setting');
      eq(await page.evaluate(() => window.__xod.lang()), 'fr', 'effective language');
    } finally { await ctx.close(); }
  });

  for (const width of [320, 412]) {
    await test(`texts fit on a ${width}px-wide phone: every status text, the panel and the settings sheet, in every language`, async () => {
      const { ctx, page, errors } = await openHome(browser, { mobile: true, viewport: { width, height: 700 } });
      try {
        await gotoEnd(page);
        for (const code of Object.keys(LOCALES)) {
          await page.evaluate((c) => window.__xod.set({ lang: c }), code);
          await sleep(120);
          // the panel
          const panel = await page.evaluate(() => {
            const g = document.getElementById('xod-gate').getBoundingClientRect();
            const more = document.getElementById('xod-more');
            const hint = document.querySelector('#xod-gate .xod-hint');
            const title = document.querySelector('#xod-gate .xod-title');
            return {
              inside: g.left >= 0 && g.right <= innerWidth, w: Math.round(g.width),
              moreClipped: more.scrollWidth > more.clientWidth + 1, hintClipped: hint.scrollWidth > hint.clientWidth + 1,
              titleClipped: title.scrollWidth > title.clientWidth + 1,
              pageScrollsSideways: document.documentElement.scrollWidth > innerWidth,
            };
          });
          assert(panel.inside && !panel.moreClipped && !panel.hintClipped && !panel.titleClipped && !panel.pageScrollsSideways, `${code}: the panel does not fit at ${width}px: ${JSON.stringify(panel)}`);
          // the status chip in every state
          for (const state of ['starting', 'on', 'waiting', 'loading', 'off', 'failed', 'broken', 'silent']) {
            await page.evaluate((x) => window.__xod.previewChip(x), state);
            const chip = await page.evaluate(() => {
              const c = document.getElementById('xod-chip');
              c.style.visibility = 'visible';
              const r = c.getBoundingClientRect();
              const n = document.getElementById('xod-count');
              return { inside: r.left >= 0 && r.right <= innerWidth, clipped: n.scrollWidth > n.clientWidth + 1, w: Math.round(r.width) };
            });
            assert(chip.inside && !chip.clipped, `${code}/${state}: the status chip does not fit at ${width}px: ${JSON.stringify(chip)}`);
          }
          // the settings sheet
          await page.evaluate(() => document.getElementById('xod-sheet').classList.add('xod-open'));
          const sheet = await page.evaluate(() => {
            const r = document.getElementById('xod-sheet').getBoundingClientRect();
            const rows = [...document.querySelectorAll('#xod-sheet .xod-row, #xod-sheet .xod-foot')];
            return {
              inside: r.left >= -1 && r.right <= innerWidth + 1,
              rowsClipped: rows.some((e) => e.scrollWidth > e.clientWidth + 1),
              pageScrollsSideways: document.documentElement.scrollWidth > innerWidth,
            };
          });
          assert(sheet.inside && !sheet.rowsClipped && !sheet.pageScrollsSideways, `${code}: the settings sheet does not fit at ${width}px: ${JSON.stringify(sheet)}`);
          await page.evaluate(() => document.getElementById('xod-sheet').classList.remove('xod-open'));
        }
        noErrors(errors);
      } finally { await ctx.close(); }
    });
  }

  await test('typing keys inside the extension\'s own widgets does not reach X\'s keyboard shortcuts', async () => {
    const { ctx, page } = await openHome(browser);
    try {
      await page.evaluate(() => { window.__keys = 0; document.addEventListener('keydown', () => { window.__keys++; }); });
      await page.click('#xod-gear');
      await page.focus('#xod-lang');
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('j');
      await sleep(100);
      eq(await page.evaluate(() => window.__keys), 0, 'keydown events that reached the page');
    } finally { await ctx.close(); }
  });

  await test('diagnostics: shows hook status, counts and log; copies; holds no cursor, id or user data', async () => {
    const { ctx, page, errors } = await openHome(browser);
    try {
      await gotoEnd(page);
      await page.click('#xod-gate-settings');                      // the sheet opens over the panel
      await page.click('#xod-diag-box summary');
      await until(page, () => /HOLD/.test(document.getElementById('xod-diag').textContent), null, 4000);
      const text = await page.textContent('#xod-diag');
      for (const needle of [`OnDemand for X ${require('../package.json').version}`, 'hook: ready', 'via manifest', 'page structure: main=1/1 primaryColumn=1 tablists=[2/sel0]', 'HomeTimeline POST cursor=- ctx=launch -> pass:first', 'HOLD #', 'cursors: +', 'graphql operations seen: HomeTimeline×', 'UA:']) {
        assert(text.includes(needle), `diagnostics lack "${needle}":\n${text}`);
      }
      assert(!/AAAAAAAA/.test(text) && !/DAAC[BT]_Home/.test(text), `a full cursor leaked into the diagnostics:\n${text}`);
      assert(!/user\d|status\/|p100\d/.test(text), `post data leaked into the diagnostics:\n${text}`);

      // close the sheet, press the real button, then read the log again
      await page.click('#xod-close');
      await page.click('#xod-more');
      await until(page, () => window.__mock.info().items >= 40);
      await page.click('#xod-gear');
      await page.click('#xod-diag-refresh');
      await until(page, () => {
        const t = document.getElementById('xod-diag').textContent;
        return /RELEASE #/.test(t) && /DONE #\d+ ok=true status=200/.test(t);
      }, null, 4000);
      await page.click('#xod-diag-copy');
      await sleep(200);
      eq(await page.textContent('#xod-diag-copy'), 'Copied', 'copy button feedback');
      const clip = await page.evaluate(() => navigator.clipboard.readText());
      assert(clip.includes('hook: ready'), 'clipboard does not hold the diagnostics');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('idle: no redraw loop once the page is quiet (battery); the only timer is a light check for navigation and dialogs', async () => {
    const { ctx, page } = await openHome(browser);
    try {
      await sleep(1200);
      const a = await page.evaluate(() => window.__xod.ticks());
      await sleep(3000);
      const b = await page.evaluate(() => window.__xod.ticks());
      assert(b - a <= 1, `${b - a} updates while nothing happens`);
    } finally { await ctx.close(); }
  });

  /* ───────── themes: the rules (no browser needed) ───────── */

  await test('themes: the built-in themes obey their own rules (strict check, easy to read) and every one has a name in every language', async () => {
    eq(THEMES.rejected, [], 'built-in themes that failed their own check');
    eq(THEMES.ids(), ['default', 'calm', 'midnight', 'sand', 'neon', 'paper', 'hourglass'], 'the built-in themes');
    for (const t of THEMES.list()) {
      const raw = JSON.parse(JSON.stringify(t));
      delete raw.builtin;
      const r = THEMES.validate(raw, { strict: true });
      assert(r.ok, `${t.id}: ${r.errors.join('; ')}`);
      if (t.id !== 'default') eq(r.warnings, [], `${t.id}: a theme we ship has to be easy to read (no warnings)`);
      assert(Object.isFrozen(t) && Object.isFrozen(t.name), `${t.id}: a built-in theme must be frozen`);
      for (const code of Object.keys(LOCALES)) assert(typeof LOCALES[code][`theme_${t.id}`] === 'string', `${code}: no name for the theme "${t.id}"`);
    }
    for (const code of Object.keys(LOCALES)) {
      for (const k of Object.keys(LOCALES[code])) if (/^theme_/.test(k)) assert(THEME_IDS.includes(k.slice(6)), `${code}: "${k}" names a theme that does not exist`);
    }
    for (const bad of ['__proto__', 'constructor', 'toString', 'nope', '', undefined, null, 5]) assert(THEMES.get(bad) === null, `get(${String(bad)}) must find nothing`);
  });

  await test('themes: a pasted theme is checked — bad colours, unknown names, markup, unreadable text and out-of-range values are refused, and nothing extra gets through', async () => {
    const sample = () => ({
      format: 1, id: 'my-theme', name: 'My theme', author: 'Someone', license: 'MIT', mode: 'auto',
      light: { bg: '#ffffff', fg: '#111111', muted: '#555555', border: '#cccccc', soft: '#eeeeee', accent: '#0a5fd0', accentFg: '#ffffff' },
      dark: { bg: '#101010', fg: '#f5f5f5', muted: '#a0a0a0', border: '#333333', soft: '#1c1c1c', accent: '#6cb0ff', accentFg: '#001428' },
      radius: 'round', shadow: 'glow',
      pattern: { type: 'dots', color: 'muted', opacity: 0.1, scale: 1 },
      scene: { type: 'burst', color: 'accent', speed: 1 },
      motion: { enter: 'pop' },
    });
    const fine = THEMES.validate(sample(), { strict: true });
    assert(fine.ok, `the sample theme should be fine: ${fine.errors.join('; ')}`);
    eq(fine.warnings, [], 'warnings for the sample theme');

    const refused = (edit, part, why) => {
      const raw = sample();
      edit(raw);
      const strict = THEMES.validate(raw, { strict: true });
      assert(!strict.ok && strict.theme === null, `${why}: should be refused`);
      assert(strict.errors.some((e) => e.includes(part)), `${why}: an error should mention "${part}", got ${JSON.stringify(strict.errors)}`);
      assert(!THEMES.validate(raw).ok, `${why}: should be refused in the normal mode too`);
    };
    const cases = [
      [(t) => { t.format = 2; }, 'format', 'format 2'],
      [(t) => { delete t.format; }, 'format', 'no format'],
      [(t) => { t.id = 'My Theme'; }, 'id', 'an id with capitals and a space'],
      [(t) => { t.id = 'a'.repeat(33); }, 'id', 'an id of 33 characters'],
      [(t) => { t.id = '-x'; }, 'id', 'an id that starts with a dash'],
      [(t) => { t.id = ''; }, 'id', 'an empty id'],
      [(t) => { t.id = '../x'; }, 'id', 'an id that looks like a path'],
      [(t) => { t.id = 'é'; }, 'id', 'an id with a non-ASCII letter'],
      [(t) => { delete t.id; }, 'id', 'no id'],
      [(t) => { t.name = '<b>x</b>'; }, 'name', 'markup in the name'],
      [(t) => { t.name = ''; }, 'name', 'an empty name'],
      [(t) => { t.name = '   '; }, 'name', 'a blank name'],
      [(t) => { t.name = 'x'.repeat(29); }, 'name', 'a name of 29 characters'],
      [(t) => { t.name = 'a\u0000b'; }, 'name', 'a control character in the name'],
      [(t) => { t.name = 'Cal\u202em'; }, 'name', 'a text-reversing character in the name'],
      [(t) => { t.name = 'Cal\u200bm'; }, 'name', 'a zero-width space in the name'],
      [(t) => { t.name = 5; }, 'name', 'a number as the name'],
      [(t) => { t.name = {}; }, 'name', 'an empty name object'],
      [(t) => { t.name = { 'e n': 'x' }; }, 'name', 'a bad language code in the name'],
      [(t) => { t.name = { en: '<x>' }; }, 'name', 'markup in a translated name'],
      [(t) => { t.name = Object.fromEntries('abcdefghijklmnopqrstuvwxyz'.split('').flatMap((a) => ['a', 'b'].map((b) => [a + b, 'x'])).slice(0, 41)); }, 'name', '41 translated names'],
      [(t) => { t.author = 'x'.repeat(41); }, 'author', 'an author of 41 characters'],
      [(t) => { t.author = '<a href=x>'; }, 'author', 'markup in the author'],
      [(t) => { t.license = 'MIT\nGPL'; }, 'license', 'a line break in the licence'],
      [(t) => { t.mode = 'sepia'; }, 'mode', 'an unknown mode'],
      [(t) => { delete t.mode; }, 'mode', 'no mode'],
      [(t) => { delete t.dark; }, 'dark', 'a theme that follows X but has no dark colours'],
      [(t) => { delete t.light; }, 'light', 'a theme that follows X but has no light colours'],
      [(t) => { t.mode = 'light'; delete t.light; }, 'light', 'a light theme without light colours'],
      [(t) => { t.mode = 'light'; t.dark.bg = 'nope'; }, 'dark.bg', 'a light theme with a broken dark palette (never dropped silently)'],
      [(t) => { t.light = 'white'; }, 'light', 'colours that are not an object'],
      [(t) => { delete t.light.accent; }, 'light.accent', 'a missing colour'],
      [(t) => { t.pattern.type = 'confetti'; }, 'pattern.type', 'an unknown pattern'],
      [(t) => { delete t.pattern.type; }, 'pattern.type', 'a pattern without a type'],
      [(t) => { t.pattern.opacity = 0.9; }, 'pattern.opacity', 'a pattern that is almost solid'],
      [(t) => { t.pattern.opacity = 0.01; }, 'pattern.opacity', 'a pattern that is invisible'],
      [(t) => { t.pattern.opacity = '0.1'; }, 'pattern.opacity', 'an opacity written as text'],
      [(t) => { t.pattern.opacity = NaN; }, 'pattern.opacity', 'an opacity that is not a number'],
      [(t) => { t.pattern.scale = 0; }, 'pattern.scale', 'a pattern scale of 0'],
      [(t) => { t.pattern.scale = 4; }, 'pattern.scale', 'a pattern scale of 4'],
      [(t) => { t.pattern.color = 'url(x)'; }, 'pattern.color', 'a pattern colour that is a URL'],
      [(t) => { t.pattern.color = 'red'; }, 'pattern.color', 'a pattern colour by name'],
      [(t) => { t.pattern = 'dots'; }, 'pattern', 'a pattern that is not an object'],
      [(t) => { t.scene.type = 'rocket'; }, 'scene.type', 'an unknown scene'],
      [(t) => { t.scene.speed = 5; }, 'scene.speed', 'a scene speed of 5'],
      [(t) => { t.scene.speed = 0; }, 'scene.speed', 'a scene speed of 0'],
      [(t) => { t.scene.color = 'javascript:alert(1)'; }, 'scene.color', 'a scene colour that is a script'],
      [(t) => { t.motion.enter = 'spin'; }, 'motion.enter', 'an unknown entrance'],
      [(t) => { t.motion = 'pop'; }, 'motion', 'a motion that is not an object'],
      [(t) => { t.radius = 'circle'; }, 'radius', 'an unknown corner shape'],
      [(t) => { t.shadow = '0 0 9px red'; }, 'shadow', 'a shadow written as CSS'],
      // readability
      [(t) => { t.light.fg = '#bbbbbb'; }, 'the text on the background', 'light text on white'],
      [(t) => { t.dark.fg = '#202020'; }, 'the text on the background', 'dark text on black'],
      [(t) => { t.light.muted = '#e0e0e0'; }, 'the secondary text', 'secondary text that nearly disappears'],
      [(t) => { t.light.accent = '#1d9bf0'; t.light.accentFg = '#1d9bf0'; }, 'the label of the main button', 'a button label in the colour of the button'],
      [(t) => { t.light.accent = '#fefefe'; t.light.accentFg = '#000000'; }, 'the main button against the background', 'a button that vanishes into the background'],
      [(t) => { t.light.soft = '#222222'; }, 'the settings icon', 'a settings icon that vanishes into its button'],
      [(t) => { t.pattern = { type: 'stripes', color: 'fg', opacity: 0.3, scale: 1 }; t.light.fg = '#767676'; }, 'the text on the pattern', 'text that stops being readable on the pattern'],
    ];
    for (const bad of ['red', '#12', '#12345', '#1234567', '#gggggg', 'rgb(0,0,0)', 'hsl(0 0% 0%)', 'url(https://example.com/a.png)', '#fff;position:fixed', 'var(--xod-bg)', 'expression(1)', '', 5, null, true, {}, ['#fff']]) {
      cases.push([(t) => { t.light.bg = bad; }, 'light.bg', `the colour ${JSON.stringify(bad)}`]);
    }
    // characters that draw nothing or turn text around: refused in every place a text can be written (the review found that the
    // first list missed the direction marks, the C1 controls, the line separators, the soft hyphen and the blank fillers)
    for (const [ch, what] of [['\u200e', 'a left-to-right mark'], ['\u200f', 'a right-to-left mark'], ['\u061c', 'an Arabic letter mark'], ['\u0085', 'a C1 control'],
      ['\u009f', 'another C1 control'], ['\u2028', 'a line separator'], ['\u2029', 'a paragraph separator'], ['\u00ad', 'a soft hyphen'], ['\u2063', 'an invisible separator'],
      ['\u180e', 'a Mongolian vowel separator'], ['\u3164', 'a Hangul filler'], ['\uffa0', 'a half-width Hangul filler'], ['\u2800', 'a Braille blank'],
      ['\u{e0041}', 'a tag character'], ['\ud800', 'half of a surrogate pair'], ['\u2066', 'an isolate'], ['\u202e', 'an override'], ['\ufeff', 'a byte order mark'],
      ['\u2060', 'a word joiner'], ['\u206a', 'a deprecated format character']]) {
      cases.push([(t) => { t.name = `Ca${ch}lm`; }, 'name', `${what} in the name`]);
      cases.push([(t) => { t.name = { en: `Ca${ch}lm` }; }, 'name', `${what} in a translated name`]);
      cases.push([(t) => { t.author = `So${ch}me`; }, 'author', `${what} in the author`]);
      cases.push([(t) => { t.license = `M${ch}IT`; }, 'license', `${what} in the licence`]);
    }
    for (const [edit, part, why] of cases) refused(edit, part, why);

    for (const v of [null, undefined, [], 'theme', 5, true]) {
      const r = THEMES.validate(v);
      assert(!r.ok && r.theme === null && r.errors.length, `${JSON.stringify(v)} is not a theme`);
    }

    // names in every script are fine; only the two joiners that some scripts and emoji need are allowed among the invisible characters
    for (const fine of ['\u{1F3F3}\u{FE0F}\u200d\u{1F308} Pride', 'می\u200cخواهم', 'هادئ', 'สงบ', '静か', '고요', 'Café été', 'a b']) {
      const t = sample();
      t.name = fine;
      t.author = fine;
      const r = THEMES.validate(t, { strict: true });
      assert(r.ok, `the name ${JSON.stringify(fine)} should be fine: ${r.errors.join('; ')}`);
    }

    // the input is copied once before anything is checked: a getter that answers differently the second time cannot make the
    // checked value differ from the stored one, and input that throws, or is too deep or too big, is refused instead of throwing
    let reads = 0;
    const live = sample();
    Object.defineProperty(live, 'id', { enumerable: true, get() { return reads++ < 2 ? 'ok-id' : '<img src=x onerror=alert(1)>'; } });
    const liveResult = THEMES.validate(live);
    assert(liveResult.ok && liveResult.theme.id === 'ok-id' && reads === 1, `a getter is read once and what is stored is what was checked: ${JSON.stringify([liveResult.ok, liveResult.theme && liveResult.theme.id, reads])}`);
    const boom = sample();
    Object.defineProperty(boom, 'name', { enumerable: true, get() { throw new Error('boom'); } });
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    for (const hostile of [boom, new Proxy({}, { ownKeys() { throw new Error('boom'); } }), revoked.proxy, new Proxy(sample(), { get() { throw new Error('boom'); } })]) {
      let r;
      try { r = THEMES.validate(hostile); } catch (e) { assert(false, `validate() must refuse unreadable input, not throw: ${e.message}`); }
      assert(!r.ok && r.theme === null && r.errors.length, 'unreadable input is refused');
    }
    const deep = {};
    for (let i = 0, cur = deep; i < 50000; i++) { cur.a = {}; cur = cur.a; }
    const wide = sample();
    wide.name = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`k${i}`, 'x']));
    const long = Object.assign(sample(), { extra: Array.from({ length: 5000 }, () => 1) });
    for (const big of [deep, wide, long]) assert(!THEMES.validate(big).ok, 'input that is too deep or too big is refused');

    // unknown fields: named in strict mode (the gallery), left out in the normal mode (the extension)
    const extra = sample();
    Object.assign(extra, { onload: 'alert(1)', script: 'x' });
    extra.pattern.href = 'https://example.com/pattern';
    extra.light.sparkle = '#ffffff';
    extra.scene.script = 'x';
    extra.motion.url = 'x';
    const named = THEMES.validate(extra, { strict: true });
    assert(!named.ok, 'unknown fields are refused in strict mode');
    for (const f of ['onload', 'script', 'pattern.href', 'light.sparkle', 'scene.script', 'motion.url']) assert(named.errors.some((e) => e.startsWith(f)), `strict mode should name "${f}": ${JSON.stringify(named.errors)}`);
    const lenient = THEMES.validate(extra);
    assert(lenient.ok, `the normal mode only ignores unknown fields: ${lenient.errors.join('; ')}`);
    const dump = JSON.stringify(lenient.theme);
    for (const w of ['onload', 'alert', 'href', 'example.com', 'sparkle', 'script', '"url"']) assert(!dump.includes(w), `"${w}" got through into the theme: ${dump}`);

    // keys that try to reach the prototype
    const sneaky = JSON.parse(JSON.stringify(sample()).replace('{', '{"__proto__":{"polluted":"yes"},"constructor":{"prototype":{"polluted2":"yes"}},'));
    const viaProto = THEMES.validate(sneaky);
    assert(viaProto.ok, `${viaProto.errors.join('; ')}`);
    assert(({}).polluted === undefined && ({}).polluted2 === undefined && viaProto.theme.polluted === undefined, 'a pasted theme polluted the prototype');
    eq(Object.keys(viaProto.theme).sort(), ['author', 'dark', 'format', 'id', 'license', 'light', 'mode', 'motion', 'name', 'pattern', 'radius', 'scene', 'shadow'], 'the fields of a validated theme');
    assert(!THEMES.validate(sneaky, { strict: true }).ok, 'strict mode names the odd keys');

    // the result is a frozen copy, with colours written one way
    const src = sample();
    src.light.bg = '#FFF';
    src.light.fg = '#0A0A0A';
    src.name = '  My theme  ';
    const res = THEMES.validate(src);
    assert(res.ok, res.errors.join('; '));
    src.light.bg = '#000000';
    src.name = 'changed';
    eq([res.theme.light.bg, res.theme.light.fg, res.theme.name], ['#ffffff', '#0a0a0a', 'My theme'], 'a copy, colours normalised, name trimmed');
    for (const part of [res.theme, res.theme.light, res.theme.dark, res.theme.pattern, res.theme.scene, res.theme.motion]) assert(Object.isFrozen(part), 'the result must be frozen');

    // optional parts and modes
    const lightOnly = sample(); lightOnly.mode = 'light'; delete lightOnly.dark;
    const darkOnly = sample(); darkOnly.mode = 'dark'; delete darkOnly.light;
    assert(THEMES.validate(lightOnly, { strict: true }).ok && THEMES.validate(darkOnly, { strict: true }).ok, 'a light-only and a dark-only theme are fine');
    const minimal = THEMES.validate({ format: 1, id: 'min', name: 'Min', mode: 'light', light: sample().light });
    assert(minimal.ok, `a minimal theme: ${minimal.errors.join('; ')}`);
    eq([minimal.theme.radius, minimal.theme.shadow, minimal.theme.motion, 'pattern' in minimal.theme, 'scene' in minimal.theme], ['soft', 'soft', { enter: 'none' }, false, false], 'what a minimal theme gets');
    const named2 = sample();
    named2.name = { en: 'My theme', ar: 'ثيمي', 'zh-CN': '我的主题', 'pt-BR': 'Meu tema' };
    named2.pattern.color = 'border';
    named2.scene.color = '#FF00AA';
    const multi = THEMES.validate(named2, { strict: true });
    assert(multi.ok, `names in several languages: ${multi.errors.join('; ')}`);
    eq([multi.theme.pattern.color, multi.theme.scene.color], ['border', '#ff00aa'], 'colour names and hex colours are both kept');
  });

  await test('themes: colour maths, what gets painted, entrance frames, names — and the default theme IS the look in content.css', async () => {
    eq([THEMES.contrast('#000000', '#ffffff').toFixed(2), THEMES.contrast('#fff', '#ffffff').toFixed(2), THEMES.contrast('#767676', '#ffffff').toFixed(2), THEMES.contrast('nope', '#fff')], ['21.00', '1.00', '4.54', 0], 'contrast');
    eq(THEMES.contrast('#123456', '#fedcba'), THEMES.contrast('#fedcba', '#123456'), 'contrast does not depend on the order');
    eq([THEMES.parseColor('#FFF'), THEMES.parseColor(' #0f1419 '), THEMES.parseColor('#ffff'), THEMES.parseColor('fff'), THEMES.parseColor(5)], [[255, 255, 255], [15, 20, 25], null, null, null], 'parseColor');

    // the button's hover colour never makes its label harder to read, and the red of the chip's warning stays readable on every background
    for (const t of THEMES.list()) {
      for (const p of [t.light, t.dark]) {
        if (!p) continue;
        const hv = THEMES.hoverOf(p.accent, p.accentFg);
        assert(THEMES.contrast(hv, p.accentFg) >= THEMES.contrast(p.accent, p.accentFg) - 0.01, `${t.id}: the hover colour ${hv} makes the label harder to read`);
        if (t.id !== 'default') assert(THEMES.contrast(THEMES.warnOn(p.bg), p.bg) >= 4.5, `${t.id}: the warning red on ${p.bg} is hard to read`);
      }
    }
    // the review's example: a black button with a mid-grey label passes the check (3.44) and the old rule made its hover colour worse (2.85)
    eq([THEMES.hoverOf('#000000', '#626262'), THEMES.validate({ format: 1, id: 'dim-label', name: 'Dim label', mode: 'light', light: { bg: '#ffffff', fg: '#111111', muted: '#555555', border: '#cccccc', soft: '#eeeeee', accent: '#000000', accentFg: '#626262' } }).ok], ['#000000', true], 'a black button with a grey label keeps its label readable on hover');
    // …and for any colours at all (seeded, so a failure repeats): the hover never lowers the label's contrast, the warning red always reaches 4.5
    let seed = 20261123;
    const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    const rhex = () => `#${[0, 1, 2].map(() => Math.floor(rnd() * 256).toString(16).padStart(2, '0')).join('')}`;
    for (let i = 0; i < 3000; i++) {
      const a = rhex();
      const f = rhex();
      const hv = THEMES.hoverOf(a, f);
      assert(THEMES.contrast(hv, f) >= THEMES.contrast(a, f) - 0.02, `the hover colour ${hv} of ${a} lowers the contrast with the label ${f}`);
      const bg = rhex();
      const w = THEMES.warnOn(bg);
      assert(/^#[0-9a-f]{6}$/.test(w) && THEMES.contrast(w, bg) >= 4.5, `the warning red ${w} on ${bg}: ${THEMES.contrast(w, bg)}`);
    }
    assert(/var\(--xod-warn,\s*#f4212e\)/.test(CSS), 'the default look keeps the old warning red as the fallback in content.css');
    eq([THEMES.warnOn('#ffffff'), THEMES.warnOn('#000000')], ['#e81f2c', '#f4212e'], 'the red keeps its hue: a little darker on white, untouched on black');

    // the default theme sets nothing; every other theme sets only known properties, with plain values
    for (const x of [false, true]) {
      const r = THEMES.resolve(THEMES.get('default'), x);
      eq([r.isDefault, r.vars, r.pattern, r.scene, r.enter, r.dark], [true, {}, null, null, 'none', x], `the default theme, X dark = ${x}`);
    }
    const SAFE = /^[#0-9a-zA-Z%.,()\s-]+$/;
    const ALWAYS = ['--xod-bg', '--xod-fg', '--xod-muted', '--xod-border', '--xod-soft', '--xod-accent', '--xod-accent-hover', '--xod-accent-fg', '--xod-warn', '--xod-shadow', '--xod-r-panel', '--xod-r-btn', '--xod-r-chip', '--xod-r-knob', '--xod-r-field'];
    for (const t of THEMES.list().filter((x) => x.id !== 'default')) {
      for (const x of [false, true]) {
        const r = THEMES.resolve(t, x);
        for (const [k, v] of Object.entries(r.vars)) {
          assert(THEMES.VAR_NAMES.includes(k), `${t.id}: unexpected property ${k}`);
          assert(typeof v === 'string' && SAFE.test(v) && !/url\(|expression|;|\{|\}|<|>|\\|["']/i.test(v), `${t.id}: unsafe value for ${k}: ${v}`);
        }
        for (const k of ALWAYS) assert(r.vars[k], `${t.id}: ${k} is not set`);
        eq('--xod-speed' in r.vars, !!t.scene, `${t.id}: the speed is set exactly when there is a scene`);
      }
    }

    // which colours: a theme that follows X takes X's shade, the others keep theirs
    const darkOf = (id, x) => THEMES.paletteOf(THEMES.get(id), x).dark;
    eq([darkOf('calm', false), darkOf('calm', true), darkOf('midnight', false), darkOf('midnight', true), darkOf('paper', false), darkOf('paper', true)], [false, true, true, true, false, false], 'light / dark by mode');
    eq(THEMES.paletteOf(THEMES.get('paper'), true).colors, THEMES.get('paper').light, 'a light theme keeps its colours in a dark X');

    // the entrance of the panel keeps it centred in every frame and ends at rest
    eq([THEMES.enterFrames('none'), THEMES.enterFrames('spin'), THEMES.enterFrames('__proto__'), THEMES.enterFrames(undefined)], [[], [], [], []], 'no frames for none or unknown names');
    for (const k of ['rise', 'pop', 'drop']) {
      const fr = THEMES.enterFrames(k);
      assert(fr.length >= 2, `${k}: frames`);
      for (const f of fr) assert(/^translateX\(-50%\)/.test(f.transform), `${k}: every frame must keep the panel centred: ${f.transform}`);
      assert(fr[0].opacity === 0 && fr[fr.length - 1].opacity === 1, `${k}: from invisible to visible`);
      assert(/^translateX\(-50%\) (translateY\(0\)|scale\(1\))$/.test(fr[fr.length - 1].transform), `${k}: ends at rest`);
    }
    eq(THEMES.enterFrames('fade'), [{ opacity: 0 }, { opacity: 1 }], 'fade');
    const copy = THEMES.enterFrames('rise');
    copy[0].opacity = 5;
    eq(THEMES.enterFrames('rise')[0].opacity, 0, 'the frames are copies');
    eq(THEMES.ENTERS.filter((k) => k !== 'none' && !THEMES.enterFrames(k).length), [], 'every entrance has frames');

    // names
    const nm = { name: { en: 'Calm', ar: 'هادئ', 'pt-BR': 'Calmo' } };
    eq(['ar', 'ar-SA', 'pt-BR', 'pt', 'fr', undefined, '__proto__'].map((l) => THEMES.nameOf(nm, l)), ['هادئ', 'هادئ', 'Calmo', 'Calm', 'Calm', 'Calm', 'Calm'], 'name by language');
    eq([THEMES.nameOf({ name: 'Plain' }, 'ar'), THEMES.nameOf({ name: { fr: 'Calme' } }, 'de')], ['Plain', 'Calme'], 'a plain name; any name when there is no English one');

    // the default theme IS the look in content.css (and so are the corner shapes, the shadow and the hover colour)
    const block = (selector) => {
      const m = new RegExp(`${selector}\\s*\\{([^}]*)\\}`).exec(CSS);
      assert(m, `content.css has no block for ${selector}`);
      return Object.fromEntries([...m[1].matchAll(/(--xod-[a-z-]+)\s*:\s*([^;]+);/g)].map((x) => [x[1], x[2].trim()]));
    };
    const cssLight = block('#xod-root');
    const cssDark = { ...cssLight, ...block('#xod-root\\.xod-dark') };
    const KEY = { bg: '--xod-bg', fg: '--xod-fg', muted: '--xod-muted', border: '--xod-border', soft: '--xod-soft', accent: '--xod-accent', accentFg: '--xod-accent-fg' };
    const def = THEMES.get('default');
    for (const [mode, css] of [['light', cssLight], ['dark', cssDark]]) {
      for (const k of THEMES.COLOR_KEYS) eq(def[mode][k], css[KEY[k]], `the default theme's ${mode} ${k} against content.css`);
    }
    eq(THEMES.hoverOf(def.light.accent, def.light.accentFg), cssLight['--xod-accent-hover'], 'the hover colour against content.css');
    const soft = THEMES.resolve(THEMES.get('hourglass'), false).vars;              // "soft" corners and "soft" shadow, as the default look
    eq(THEMES.resolve(THEMES.get('hourglass'), true).vars['--xod-shadow'], cssDark['--xod-shadow'], 'the soft shadow in a dark X against content.css');
    eq(soft['--xod-shadow'], cssLight['--xod-shadow'], 'the soft shadow against content.css');
    const fallbacks = [...CSS.matchAll(/var\((--xod-r-[a-z]+),\s*([^)]+)\)/g)];
    assert(fallbacks.length >= 9, `the corner shapes in content.css: ${fallbacks.length}`);
    for (const m of fallbacks) eq(m[2].trim(), soft[m[1]], `the fallback of ${m[1]} in content.css against the "soft" corners`);
    for (const name of THEMES.VAR_NAMES) assert(name in cssLight || new RegExp(`var\\(${name},`).test(CSS), `${name} has no default in content.css`);
  });

  /* ───────── themes: the person's own — the rules (no browser needed) ───────── */

  // a small deterministic random source, so a failure can be repeated
  const lcg = (seed) => () => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const ownBase = () => ({
    format: 1, id: 'mine', name: 'Mine', mode: 'light', radius: 'round', shadow: 'soft',
    light: { bg: '#ffffff', fg: '#111111', muted: '#555555', border: '#cccccc', soft: '#eeeeee', accent: '#aa2255', accentFg: '#ffffff' },
  });
  const KEYS = ['author', 'dark', 'format', 'id', 'license', 'light', 'mode', 'motion', 'name', 'pattern', 'radius', 'scene', 'shadow'];

  await test('themes: a theme code is read — pasted text or a file — checked by the same rules, and refused with a reason; an id that is taken is never reused', async () => {
    const code = (o) => JSON.stringify(o);
    const ok = THEMES.parseCode(code(ownBase()), []);
    assert(ok.ok && ok.reason === '' && !ok.renamed && Object.isFrozen(ok.theme), `a good code: ${JSON.stringify(ok)}`);
    eq([ok.theme.id, ok.theme.name, ok.theme.mode, ok.theme.light.accent], ['mine', 'Mine', 'light', '#aa2255'], 'what was read');

    // the reasons
    const why = (t) => THEMES.parseCode(t, []).reason;
    eq([why(''), why('   \n\t '), why('\ufeff'), why(undefined), why(null), why(5), why({})], ['empty', 'empty', 'empty', 'empty', 'empty', 'empty', 'empty'], 'nothing to read');
    eq([why('not json'), why('{"format":1,'), why('{\'a\':1}'), why('1 2')], ['json', 'json', 'json', 'json'], 'not JSON');
    eq([why('[]'), why('null'), why('"text"'), why('42'), why('{}')], ['theme', 'theme', 'theme', 'theme', 'theme'], 'JSON that is not a theme');
    const pad = (n) => code(ownBase()) + ' '.repeat(n - code(ownBase()).length);
    assert(THEMES.parseCode(pad(THEMES.CODE_MAX), []).ok, 'a code of exactly the longest size is read');
    eq(why(pad(THEMES.CODE_MAX + 1)), 'large', 'one character more is too large (and is not even parsed)');
    eq(why('x'.repeat(5e6)), 'large', 'a huge text is refused at once');
    assert(THEMES.parseCode('\ufeff' + code(ownBase()), []).ok, 'a byte order mark in front (some editors write one) does not matter');
    assert(THEMES.parseCode(`\n\n  ${code(ownBase())}  \n`, []).ok, 'white space around the code does not matter');
    const bad = THEMES.parseCode(code({ ...ownBase(), light: { ...ownBase().light, fg: '#cccccc' } }), []);
    assert(!bad.ok && bad.reason === 'theme' && bad.theme === null && bad.errors.some((e) => /hard to read/.test(e)), `an unreadable theme is refused with the reason: ${JSON.stringify(bad)}`);

    // ids: a built-in id, an id already in use or both are never taken again
    eq(THEMES.parseCode(code({ ...ownBase(), id: 'calm' }), []).theme.id, 'calm-2', 'the id of a built-in theme');
    eq(THEMES.parseCode(code({ ...ownBase(), id: 'default' }), []).theme.id, 'default-2', 'the id of the default theme');
    const r2 = THEMES.parseCode(code(ownBase()), ['mine']);
    eq([r2.theme.id, r2.renamed], ['mine-2', true], 'an id in use');
    eq(THEMES.parseCode(code(ownBase()), ['mine', 'mine-2', 'mine-3']).theme.id, 'mine-4', 'the next free one');
    eq(THEMES.parseCode(code({ ...ownBase(), id: 'calm' }), ['calm-2']).theme.id, 'calm-3', 'a built-in id and the next one in use');
    const long = 'a'.repeat(32);
    const rl = THEMES.parseCode(code({ ...ownBase(), id: long }), [long]);
    assert(rl.ok && rl.theme.id.length <= 32 && /-2$/.test(rl.theme.id), `a long id keeps its length: ${rl.theme && rl.theme.id}`);
    eq(THEMES.parseCode(code(ownBase()), ['other']).renamed, false, 'an id that is free stays');
    const taken = ['mine'];
    THEMES.parseCode(code(ownBase()), taken);
    eq(taken, ['mine'], 'the list of ids in use is not changed');
  });

  await test('themes: what is exported reads back as the same theme — the built-in ones, mine, every mode — and the text is plain JSON in the documented order', async () => {
    for (const t of THEMES.list()) {
      const text = THEMES.exportCode(t);
      assert(text.startsWith('{\n') && text.endsWith('}\n') && !text.includes('builtin'), `${t.id}: the shape of the text`);
      const back = THEMES.parseCode(text, []);
      assert(back.ok, `${t.id}: ${JSON.stringify(back.errors)}`);
      eq(back.theme.id, THEMES.uniqueId(t.id, THEMES.ids()), `${t.id}: a built-in id is not taken again`);
      eq(JSON.stringify({ ...back.theme, id: t.id }), JSON.stringify({ ...t, builtin: undefined }), `${t.id}: the same theme comes back`);
      eq(Object.keys(JSON.parse(text)), ['format', 'id', 'name', 'author', 'license', 'mode', 'light', 'dark', 'radius', 'shadow', 'pattern', 'scene', 'motion'].filter((k) => k in t), `${t.id}: the fields in the order of the documentation`);
      const canon = (o) => JSON.stringify(o, (k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((x) => [x, v[x]])) : v));
      eq(canon(JSON.parse(text)), canon({ ...t, builtin: undefined }), `${t.id}: nothing is added or lost`);
    }
    const lines = THEMES.exportCode(THEMES.get('neon')).split('\n');
    assert(lines.some((l) => /^ {2}"dark": \{ "bg": "#0e0718", /.test(l)), 'one palette on one line');
    assert(lines.length < 20, `a theme is a short text: ${lines.length} lines`);
    eq(THEMES.exportCode(THEMES.parseCode(THEMES.exportCode(THEMES.get('sand')), []).theme), THEMES.exportCode(THEMES.parseCode(THEMES.exportCode(THEMES.parseCode(THEMES.exportCode(THEMES.get('sand')), []).theme), []).theme), 'export, import, export again: the same text');
    // a theme with names in several languages keeps them all
    const many = THEMES.validate({ ...ownBase(), name: { en: 'Mine', ar: 'ثيمي', ja: '私の' } }).theme;
    eq(THEMES.parseCode(THEMES.exportCode(many), []).theme.name, { en: 'Mine', ar: 'ثيمي', ja: '私の' }, 'names in several languages');
  });

  await test('themes: hostile theme codes — damaged, mutated and invented text never throws, and whatever is accepted is a plain, frozen, strictly valid theme', async () => {
    const rnd = lcg(20261127);
    const pick = (list) => list[Math.floor(rnd() * list.length)];
    const source = THEMES.exportCode(THEMES.get('neon'));
    const pool = ['{', '}', '[', ']', '"', ':', ',', '.', '-', '#', '0', '9', 'a', 'f', 'z', '<', '>', ' ', '\n', '\u0000', '\u202e', '\u200b', '\ud800', '\\', 'e', 'null', '1e999', '"__proto__"', '"constructor"'];
    let accepted = 0;
    let refused = 0;
    const accept = (text, at) => {
      let r;
      try { r = THEMES.parseCode(text, ['taken']); } catch (e) { assert(false, `${at}: parseCode() threw ${e.message} on ${JSON.stringify(text).slice(0, 120)}`); }
      if (!r.ok) { refused++; assert(r.theme === null && r.reason, `${at}: a refusal has a reason and no theme`); return; }
      accepted++;
      const t = r.theme;
      assert(Object.isFrozen(t) && Object.isFrozen(t.light || t.dark), `${at}: the theme is frozen`);
      assert(Object.keys(t).every((k) => KEYS.includes(k)), `${at}: unknown fields in ${Object.keys(t)}`);
      assert(THEMES.validate(t, { strict: true }).ok, `${at}: an accepted theme is strictly valid: ${JSON.stringify(THEMES.validate(t, { strict: true }).errors)}`);
      assert(/^[a-z0-9][a-z0-9-]{0,31}$/.test(t.id) && t.id !== 'taken' && !THEMES.ids().includes(t.id), `${at}: the id ${t.id}`);
      assert(!/[<>\u0000-\u001f\u200b-\u200f\u202a-\u202e]/.test(JSON.stringify(t.name)), `${at}: the name ${JSON.stringify(t.name)}`);
      assert(({}).polluted === undefined && Object.getPrototypeOf(t) === Object.prototype, `${at}: the prototype`);
    };
    // 1. the real text with a few characters changed, removed or doubled
    for (let i = 0; i < 2500; i++) {
      let s = source;
      for (let k = 0, n = 1 + Math.floor(rnd() * 3); k < n; k++) {
        const at = Math.floor(rnd() * s.length);
        const op = rnd();
        if (op < 0.5) s = s.slice(0, at) + pick(pool) + s.slice(at + 1);
        else if (op < 0.75) s = s.slice(0, at) + s.slice(at + 1 + Math.floor(rnd() * 6));
        else s = s.slice(0, at) + s.slice(at, at + 1 + Math.floor(rnd() * 12)) + s.slice(at);
      }
      accept(s, `mutation ${i}`);
    }
    // 2. invented JSON: objects and lists nested at random, with the field names that matter
    const names = ['format', 'id', 'name', 'mode', 'light', 'dark', 'bg', 'fg', 'pattern', 'scene', 'motion', 'type', 'opacity', 'speed', 'radius', '__proto__', 'constructor', 'prototype', 'toString', 'x'];
    const value = (depth) => {
      const r = rnd();
      if (depth > 5 || r < 0.35) return pick([1, 0, -1, 0.5, 1e9, 'light', 'auto', '#ffffff', '#000', 'neon', '', 'x'.repeat(40), true, false, null, '<b>', 'calm']);
      if (r < 0.5) return Array.from({ length: Math.floor(rnd() * 4) }, () => value(depth + 1));
      return Object.fromEntries(Array.from({ length: Math.floor(rnd() * 8) }, () => [pick(names), value(depth + 1)]));
    };
    for (let i = 0; i < 1500; i++) accept(JSON.stringify(value(0)), `invented ${i}`);
    // 3. the odd text
    for (const odd of ['{"__proto__":{"polluted":1}}', '{"a":'.repeat(2000), '['.repeat(200000), '\u0000'.repeat(100), '{"format":1,"id":"x","name":"\u202ex","mode":"auto"}', `{"format":1,"id":"x","name":${JSON.stringify('x'.repeat(30))}}`]) accept(odd, 'odd');
    assert(accepted > 20 && refused > 500, `the fuzz must reach both outcomes: accepted ${accepted}, refused ${refused}`);
    // 4. what the checker takes in (a list of 5000, an object of 5000 keys) is bounded
    assert(!THEMES.parseCode(JSON.stringify({ ...ownBase(), extra: Array.from({ length: 5000 }, () => 1) }), []).ok, 'a list of 5000 numbers is refused');
  });

  await test('themes: the kept list is checked again whenever it is read — damaged entries, repeated and built-in ids and anything past the limit are dropped', async () => {
    const mk = (id, accent = '#aa2255') => ({ ...ownBase(), id, name: id, light: { ...ownBase().light, accent } });
    const good = Array.from({ length: 5 }, (_, i) => mk(`t${i}`));
    eq(THEMES.loadCustom({ v: 1, list: good }).map((t) => t.id), ['t0', 't1', 't2', 't3', 't4'], 'the usual shape');
    eq(THEMES.loadCustom(good).map((t) => t.id), ['t0', 't1', 't2', 't3', 't4'], 'a bare list is read too');
    for (const nothing of [undefined, null, 0, 1, 'text', true, {}, { list: 'x' }, { v: 1 }, { v: 1, list: {} }, [], [null, 5, 'x', [], {}]]) eq(THEMES.loadCustom(nothing), [], `nothing to keep in ${JSON.stringify(nothing)}`);
    // damaged and repeated entries
    const mixed = [mk('a'), { ...mk('b'), light: { ...mk('b').light, fg: '#eeeeee' } }, mk('a', '#112233'), mk('calm'), mk('default'), null, 'x', mk('c'), { ...mk('d'), format: 2 }];
    eq(THEMES.loadCustom(mixed).map((t) => [t.id, t.light.accent]), [['a', '#aa2255'], ['c', '#aa2255']], 'unreadable, repeated, built-in, damaged: dropped; the first of two equal ids wins');
    assert(THEMES.loadCustom(mixed).every((t) => Object.isFrozen(t) && !t.builtin), 'frozen, and never marked as a built-in theme');
    // the limit: no more than MAX_CUSTOM are kept, and no more than three times that many are even looked at
    const many = Array.from({ length: 40 }, (_, i) => mk(`m${i}`));
    eq(THEMES.loadCustom(many).map((t) => t.id), many.slice(0, THEMES.MAX_CUSTOM).map((t) => t.id), 'the first ones are kept');
    const junk = Array.from({ length: THEMES.MAX_CUSTOM * 3 }, () => null);
    eq(THEMES.loadCustom([...junk, mk('late')]), [], 'a list that starts with too many damaged entries is given up on');
    eq(THEMES.loadCustom([...junk.slice(1), mk('late')]).map((t) => t.id), ['late'], 'just inside what is looked at');
    const t0 = Date.now();
    THEMES.loadCustom(Array.from({ length: 2e6 }, () => 1));
    assert(Date.now() - t0 < 500, 'a huge stored list is not walked');
    // hostile entries
    const proto = JSON.parse('{"v":1,"list":[{"__proto__":{"polluted":1}}, {"format":1,"id":"p","name":"P","mode":"auto","light":{"bg":"#fff","fg":"#000","muted":"#444","border":"#ccc","soft":"#eee","accent":"#a00","accentFg":"#fff"},"dark":{"bg":"#000","fg":"#fff","muted":"#bbb","border":"#333","soft":"#111","accent":"#f66","accentFg":"#000"},"__proto__":{"polluted":2}}]}');
    const kept = THEMES.loadCustom(proto);
    eq(kept.map((t) => t.id), ['p'], 'the entry with a prototype key is read for what it is');
    assert(({}).polluted === undefined && kept[0].polluted === undefined, 'nothing reached the prototype');
  });

  await test('themes: ids and names — made from a name, never taken twice, never longer than allowed, and the editor\'s working copy is the theme it came from', async () => {
    eq([THEMES.slug('My Theme'), THEMES.slug('  Café  Crème!! '), THEMES.slug('日本語'), THEMES.slug('ثيمي'), THEMES.slug(''), THEMES.slug(null), THEMES.slug('---'), THEMES.slug('A'.repeat(60))], ['my-theme', 'cafe-creme', 'theme', 'theme', 'theme', 'theme', 'theme', 'a'.repeat(24)], 'slug');
    assert(/^[a-z0-9][a-z0-9-]{0,31}$/.test(THEMES.slug('x-'.repeat(40))), 'a slug is always a valid id');
    eq([THEMES.uniqueId('mine', []), THEMES.uniqueId('mine', ['mine']), THEMES.uniqueId('mine', new Set(['mine', 'mine-2'])), THEMES.uniqueId('Bad Id', []), THEMES.uniqueId(undefined, ['theme'])], ['mine', 'mine-2', 'mine-3', 'theme', 'theme-2'], 'uniqueId');
    // names: only what a name may hold, at most NAME_MAX, never half of a surrogate pair
    eq(THEMES.cleanName('A<b>B'), 'AbB', 'markup characters go');
    eq(THEMES.cleanName('x\u202ey\u200bz\u0000'), 'xyz', 'direction marks, zero-width and control characters go');
    eq(THEMES.cleanName('م\u200cن'), 'م\u200cن', 'the joiner that Persian needs stays');
    eq(THEMES.cleanName('😀'.repeat(20)).length <= THEMES.NAME_MAX && /^(?:😀)+$/u.test(THEMES.cleanName('😀'.repeat(20))), true, 'an emoji is never cut in half');
    eq(THEMES.cleanName('y'.repeat(50)).length, THEMES.NAME_MAX, 'the longest name');
    eq([THEMES.cleanName(null), THEMES.cleanName(undefined), THEMES.cleanName(12)], ['', '', '12'], 'odd input');
    assert(THEMES.validate({ ...ownBase(), name: THEMES.cleanName('<script>alert(1)</script> ok') }).ok, 'a cleaned name is always accepted');
    eq([THEMES.copyName('Calm', []), THEMES.copyName('Calm', ['Calm 2']), THEMES.copyName('Calm 2', ['Calm 2']), THEMES.copyName('', []), THEMES.copyName('  ', ['Theme 2'])], ['Calm 2', 'Calm 3', 'Calm 3', 'Theme 2', 'Theme 3'], 'copyName');
    const longCopy = THEMES.copyName('n'.repeat(28), []);
    assert(longCopy.length <= THEMES.NAME_MAX && /^n+ 2$/.test(longCopy), `a copy of a long name still fits: ${longCopy}`);
    assert(THEMES.validate({ ...ownBase(), name: THEMES.copyName('😀'.repeat(14), []) }).ok, 'a copy of a name made of emoji fits too');

    // the editor's working copy: back to the theme it was made from, whatever the theme is
    for (const t of THEMES.list()) {
      const d = THEMES.draftOf(t, 'en');
      eq(THEMES.COLOR_KEYS.filter((k) => !d.light[k] || !d.dark[k]), [], `${t.id}: both palettes are in the working copy`);
      const back = THEMES.validate(THEMES.themeOf(d));
      assert(back.ok, `${t.id}: ${JSON.stringify(back.errors)}`);
      eq(JSON.stringify(back.theme), JSON.stringify({ ...t, builtin: undefined }), `${t.id}: the working copy gives the same theme back`);
      d.light.bg = '#123456';
      assert(!t.light || t.light.bg !== '#123456', `${t.id}: the working copy is a copy`);
    }
    const d = THEMES.draftOf(THEMES.validate({ ...ownBase(), name: { en: 'Mine', ar: 'ثيمي' } }).theme, 'ar');
    eq([d.name, THEMES.themeOf(d).name], ['ثيمي', { en: 'Mine', ar: 'ثيمي' }], 'names in several languages are kept while the name is untouched');
    d.name = 'New';
    eq(THEMES.themeOf(d).name, 'New', 'and replaced once it is changed');
    eq(THEMES.themeOf({ ...THEMES.draftOf(THEMES.get('calm'), 'en'), id: null }).id, 'draft', 'a new theme has a placeholder id until it is saved');
  });

  await test('themes: the readability list the editor shows is the checker\'s own — the same verdict as validate(), for every kind of palette', async () => {
    const rnd = lcg(77);
    const pick = (list) => list[Math.floor(rnd() * list.length)];
    const rndHex = () => `#${Math.floor(rnd() * 0xffffff).toString(16).padStart(6, '0')}`;
    const best = (bg) => (THEMES.contrast('#000000', bg) >= THEMES.contrast('#ffffff', bg) ? '#000000' : '#ffffff');
    const palette = () => {
      if (rnd() < 0.3) return Object.fromEntries(THEMES.COLOR_KEYS.map((k) => [k, rndHex()]));                  // anything
      const bg = rndHex();
      const accent = rndHex();
      return { bg, fg: best(bg), muted: rnd() < 0.5 ? best(bg) : rndHex(), border: rndHex(), soft: rnd() < 0.7 ? bg : rndHex(), accent, accentFg: best(accent) };
    };
    let good = 0;
    let refused = 0;
    let warned = 0;
    for (let i = 0; i < 600; i++) {
      const mode = pick(['auto', 'light', 'dark']);
      const pattern = rnd() < 0.5 ? null : { type: pick(THEMES.PATTERNS), color: pick([...THEMES.COLOR_REFS, rndHex()]), opacity: 0.04 + rnd() * 0.26, scale: 1 };
      const t = { format: 1, id: 'x', name: 'X', mode, light: palette(), dark: palette() };
      if (pattern) t.pattern = { ...pattern, opacity: Math.round(pattern.opacity * 100) / 100 };
      const v = THEMES.validate(t);
      const shades = mode === 'auto' ? ['light', 'dark'] : [mode];
      const rows = shades.flatMap((s) => THEMES.readability(t[s], t.pattern || null));
      const bad = rows.filter((r) => r.level === 'bad');
      const warn = rows.filter((r) => r.level === 'warn');
      eq(v.ok, bad.length === 0, `case ${i}: the editor and the checker disagree (${JSON.stringify(rows.filter((r) => r.level !== 'ok').map((r) => [r.id, r.ratio]))})`);
      if (v.ok) { good++; eq(v.warnings.length, warn.length, `case ${i}: the advice`); } else { refused++; eq(v.errors.filter((e) => /hard to read/.test(e)).length, bad.length, `case ${i}: the refusals`); }
      if (warn.length) warned++;
      for (const r of rows) assert(r.ratio >= 1 && r.ratio <= 21 && r.min > 0 && (r.level !== 'bad' || r.ratio < r.min) && (r.level !== 'ok' || r.ratio >= Math.max(r.min, r.soft)), `case ${i}: ${JSON.stringify(r)}`);
    }
    assert(good > 60 && refused > 60 && warned > 10, `the cases must reach every verdict: good ${good}, refused ${refused}, advice ${warned}`);
    // every line the editor can show has a pair of colour names in the language files (a pattern line is about the pattern)
    const ids = new Set(THEMES.readability(THEMES.get('calm').light, THEMES.get('calm').pattern).map((r) => r.id));
    eq([...ids].sort(), ['accent', 'icon', 'label', 'muted', 'patMuted', 'patText', 'text'], 'the checks that exist');
    // a pattern is worse than a plain background: the same palette can pass without it and fail with it
    const pal = { bg: '#ffffff', fg: '#9a9a9a', muted: '#9a9a9a', border: '#ccc', soft: '#fff', accent: '#aa2255', accentFg: '#fff' };
    assert(THEMES.readability(pal, null).some((r) => r.id === 'text' && r.level === 'bad'), 'sanity: grey text on white is refused');
    const solid = { ...pal, fg: '#595959', muted: '#595959' };
    assert(!THEMES.readability(solid, null).some((r) => r.level === 'bad'), 'readable without a pattern');
    assert(THEMES.readability(solid, { type: 'dots', color: '#000000', opacity: 0.3, scale: 1 }).some((r) => r.id === 'patText' && r.level === 'bad'), 'but not on a strong dark pattern');
  });

  await test('themes: every rule that starts a scene animation also needs the panel to be on screen (.xod-on), so nothing runs behind a hidden panel', async () => {
    const selectors = [...CSS.matchAll(/(?:^|\n)([^{}\n]*\.xod-(?:hot|busy)\b[^{}\n]*)\{/g)].map((m) => m[1].trim());
    assert(selectors.length >= 5, `the rules for the hover and busy states: ${selectors.length}`);
    eq(selectors.filter((s) => !/\.xod-on\b/.test(s)), [], 'rules for .xod-hot or .xod-busy without .xod-on');
  });

  /* ───────── themes: in the page ───────── */

  await test('themes: the default theme changes nothing — no style on the interface, no extra elements, no motion, the old colours and shapes', async () => {
    for (const x of ['light', 'dark']) {
      const { ctx, page, errors } = await openHome(browser, { query: `?theme=${x}` });
      try {
        await spyAnimate(page);
        await gotoEnd(page);
        await untilPanel(page, true);
        await sleep(400);
        const got = await page.evaluate(() => {
          const root = document.getElementById('xod-root');
          const gate = document.getElementById('xod-gate');
          const cs = (id) => getComputedStyle(document.getElementById(id));
          return {
            set: [...root.style].filter((n) => n !== '--xod-left' && n !== '--xod-width'),
            scheme: root.style.getPropertyValue('color-scheme'),
            theme: root.getAttribute('data-theme'),
            extra: document.querySelectorAll('.xod-deco, .xod-scene').length,
            kids: [...gate.children].map((c) => c.id || c.className),
            chipBg: cs('xod-chip').backgroundColor, gateBg: cs('xod-gate').backgroundColor, btnBg: cs('xod-more').backgroundColor,
            radii: [cs('xod-chip').borderTopLeftRadius, cs('xod-gate').borderTopLeftRadius, cs('xod-more').borderTopLeftRadius],
            entrances: window.__anims.filter((a) => a.id === 'xod-gate').length,
          };
        });
        eq(got, {
          set: [], scheme: '', theme: 'default', extra: 0, kids: ['xod-title', 'xod-hint', 'xod-more', 'xod-gate-settings'],
          chipBg: x === 'dark' ? 'rgb(0, 0, 0)' : 'rgb(255, 255, 255)', gateBg: x === 'dark' ? 'rgb(0, 0, 0)' : 'rgb(255, 255, 255)', btnBg: 'rgb(29, 155, 240)',
          radii: ['999px', '18px', '999px'], entrances: 0,
        }, `the default theme in a ${x} X`);
        noErrors(errors);
      } finally { await ctx.close(); }
    }
  });

  await test('themes: every theme paints the chip, the panel, the button and the settings sheet from its palette — in X\'s light, dim and dark', async () => {
    const { ctx, page, errors } = await openHome(browser, { query: '?theme=light' });
    try {
      await gotoEnd(page);
      await untilPanel(page, true);
      for (const id of THEME_IDS) {
        for (const x of ['light', 'dim', 'dark']) {
          await page.evaluate(([t, mode]) => { window.__xod.set({ theme: t }); window.__mock.setTheme(mode); window.__xod.tick(); }, [id, x]);
          await sleep(60);
          const dark = x !== 'light';
          const theme = THEMES.get(id);
          const want = THEMES.paletteOf(theme, dark).colors;
          const vars = THEMES.resolve(theme, dark).vars;
          const got = await page.evaluate(() => {
            const cs = (sel) => getComputedStyle(document.querySelector(sel));
            const root = document.getElementById('xod-root');
            return {
              chip: [cs('#xod-chip').backgroundColor, cs('#xod-chip').color, cs('#xod-chip').borderTopColor],
              gate: [cs('#xod-gate').backgroundColor, cs('#xod-gate .xod-title').color, cs('#xod-gate .xod-hint').color],
              button: [cs('#xod-more').backgroundColor, cs('#xod-more').color],
              sheet: cs('#xod-sheet').backgroundColor,
              radii: [cs('#xod-chip').borderTopLeftRadius, cs('#xod-gate').borderTopLeftRadius, cs('#xod-more').borderTopLeftRadius],
              scheme: root.style.getPropertyValue('color-scheme'), attr: root.getAttribute('data-theme'),
              warn: (() => {                                           // the chip's "something is wrong" text, made visible for an instant
                const chip = document.getElementById('xod-chip');
                const had = chip.classList.contains('xod-warn');
                chip.classList.add('xod-warn');
                const c = getComputedStyle(document.getElementById('xod-count')).color;
                if (!had) chip.classList.remove('xod-warn');
                return c;
              })(),
            };
          });
          const rgb = hexRgb;
          const where = `${id} in a ${x} X`;
          eq(got.warn, id === 'default' ? 'rgb(244, 33, 46)' : rgb(vars['--xod-warn']), `${where}: the warning text of the chip`);
          assert(id === 'default' || THEMES.contrast(vars['--xod-warn'], want.bg) >= 4.5, `${where}: the warning text of the chip is hard to read`);
          eq(got.chip, [rgb(want.bg), rgb(want.fg), rgb(want.border)], `${where}: the chip`);
          eq(got.gate, [rgb(want.bg), rgb(want.fg), rgb(want.muted)], `${where}: the panel`);
          eq(got.button, [rgb(want.accent), rgb(want.accentFg)], `${where}: the button`);
          eq(got.sheet, rgb(want.bg), `${where}: the settings sheet`);
          eq(got.radii, id === 'default' ? ['999px', '18px', '999px'] : [vars['--xod-r-chip'], vars['--xod-r-panel'], vars['--xod-r-btn']], `${where}: the corners`);
          eq([got.scheme, got.attr], [id === 'default' ? '' : THEMES.resolve(theme, dark).scheme, id], `${where}: colour scheme and theme name on the root`);
        }
      }
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  for (const vp of [
    { name: 'desktop', opt: {}, hover: true },
    { name: 'a 320px phone', opt: { mobile: true, viewport: { width: 320, height: 700 } }, hover: false },
  ]) {
    await test(`themes: no theme moves or resizes the chip, the button or the edges of the panel (${vp.name}), and the last post stays clear of the panel`, async () => {
      const { ctx, page, errors } = await openHome(browser, vp.opt);
      try {
        await gotoEnd(page);
        await untilPanel(page, true);
        const rects = () => page.evaluate(() => {
          const r = (sel) => { const b = document.querySelector(sel).getBoundingClientRect(); return [b.left, b.right, b.top, b.bottom]; };
          const scene = document.querySelector('.xod-scene[data-place="peek"]');
          const last = [...document.querySelectorAll('article[data-pid]')].map((a) => a.getBoundingClientRect().bottom).sort((p, q) => q - p)[0];
          return { chip: r('#xod-chip'), more: r('#xod-more'), link: r('#xod-gate-settings'), gate: r('#xod-gate'), lastBottom: last, peekTop: scene ? scene.getBoundingClientRect().top : null };   // (the box of the creature includes the room for its jumps)
        });
        const same = (a, b, msg) => { for (let i = 0; i < a.length; i++) assert(Math.abs(a[i] - b[i]) <= 0.6, `${msg}: ${JSON.stringify(a)} instead of ${JSON.stringify(b)}`); };
        let base = null;
        for (const id of THEME_IDS) {
          await page.evaluate((t) => window.__xod.set({ theme: t }), id);
          await page.evaluate(() => window.__xod.tick());
          await gotoEnd(page, { wait: 300 });                                 // a theme may add room under the posts: scroll to the new end
          await sleep(300);
          const m = await rects();
          if (!base) base = m;
          same(m.chip, base.chip, `${id}: the chip moved or changed its size`);
          same(m.more, base.more, `${id}: the button moved or changed its size`);
          same(m.link, base.link, `${id}: the settings link moved`);
          same([m.gate[0], m.gate[1], m.gate[3]], [base.gate[0], base.gate[1], base.gate[3]], `${id}: the panel's left, right or bottom edge moved`);
          const grew = base.gate[2] - m.gate[2];
          if (SCENE_OF[id] === 'hourglass') assert(grew >= 40 && grew <= 60, `${id}: the panel should grow upwards by the hourglass only (grew ${grew}px)`);
          else assert(Math.abs(grew) <= 0.6, `${id}: the panel's height changed by ${grew}px`);
          assert(m.lastBottom <= m.gate[2] + 1, `${id}: the last post is behind the panel (${m.lastBottom} > ${m.gate[2]})`);
          if (m.peekTop !== null) assert(m.lastBottom <= m.peekTop + 1, `${id}: the creature on the panel's edge covers the last post (${m.lastBottom} > ${m.peekTop})`);
          if (vp.hover) {
            await page.hover('#xod-more');
            await sleep(300);
            const h = await rects();
            same(h.more, m.more, `${id}: the button moved while the pointer is on it`);
            same(h.gate, m.gate, `${id}: the panel moved while the pointer is on the button`);
            await page.mouse.move(2, 2);
            await sleep(150);
          }
        }
        noErrors(errors);
      } finally { await ctx.close(); }
    });
  }

  await test('themes: the room that a tall panel needs under the last post is given back when the page is left or the extension is switched off — no blank scroll room stays behind', async () => {
    const { ctx, page, errors } = await openHome(browser, { mobile: true, viewport: { width: 320, height: 700 }, settings: { theme: 'hourglass', lang: 'ru' } });
    try {
      await gotoEnd(page);
      await untilPanel(page, true);
      const room = () => page.evaluate(() => {
        const s = document.getElementById('xod-spacer');
        return { on: s.classList.contains('xod-on'), inline: s.style.height, css: getComputedStyle(s).height };
      });
      const tall = await room();
      assert(tall.on && parseFloat(tall.css) > 300, `the hourglass panel in Russian on a 320px phone needs more than the usual 300px: ${JSON.stringify(tall)}`);
      // leaving the home timeline: the room goes away completely (the old code kept the taller height, as an inline style, for good)
      await page.evaluate(() => window.__mock.navigate('/someone/status/777'));
      await sleep(1000);
      eq(await room(), { on: false, inline: '', css: '0px' }, 'the room on another page');
      // coming back: the panel and its room are back
      await page.evaluate(() => window.__mock.navigate('/home'));
      await sleep(1000);
      await untilPanel(page, true);
      const again = await room();
      assert(again.on && parseFloat(again.css) > 300, `the room after coming back: ${JSON.stringify(again)}`);
      // switched off: the same
      await page.evaluate(() => { window.__xod.set({ enabled: false }); window.__xod.tick(); });
      eq(await room(), { on: false, inline: '', css: '0px' }, 'the room after the extension is switched off');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('start-up: saved settings that arrive late (slow storage), after the hook has spoken and the interface is on screen, are shown as soon as they come — language, switch, theme', async () => {
    const { ctx, page, errors } = await openHome(browser, { slowStorage: { ms: 1000, value: { enabled: true, lang: 'ar', theme: 'neon' } }, query: '?theme=light' });
    try {
      await sleep(2200);
      const got = await page.evaluate(() => {
        const root = document.getElementById('xod-root');
        return {
          dir: root.getAttribute('dir'), theme: root.getAttribute('data-theme'), lang: document.getElementById('xod-lang').value,
          switchOn: document.getElementById('xod-switch').getAttribute('aria-checked'), title: document.querySelector('#xod-sheet .xod-h').textContent,
          picked: [...document.querySelectorAll('.xod-swatch')].filter((b) => b.getAttribute('aria-checked') === 'true').map((b) => b.dataset.theme),
          chipBg: getComputedStyle(document.getElementById('xod-chip')).backgroundColor,
        };
      });
      eq(got, { dir: 'rtl', theme: 'neon', lang: 'ar', switchOn: 'true', title: LOCALES.ar.title, picked: ['neon'], chipBg: hexRgb(THEMES.get('neon').dark.bg) }, 'what the interface shows once the late settings have arrived');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('themes: the picker in the settings sheet — one button per theme, chosen by click or arrow keys, saved, kept after a reload, named in the language in use', async () => {
    const { ctx, page, errors } = await openHome(browser, { query: '?theme=light' });
    try {
      await page.click('#xod-gear');
      const info = () => page.evaluate(() => {
        const sw = [...document.querySelectorAll('.xod-swatch')];
        return {
          ids: sw.map((b) => b.dataset.theme),
          names: sw.map((b) => b.querySelector('.xod-sw-name').textContent),
          checked: sw.filter((b) => b.getAttribute('aria-checked') === 'true').map((b) => b.dataset.theme),
          tab0: sw.filter((b) => b.tabIndex === 0).map((b) => b.dataset.theme),
          label: document.getElementById('xod-theme-label').textContent,
          roles: [document.getElementById('xod-themes').getAttribute('role'), [...new Set(sw.map((b) => b.getAttribute('role')))], document.getElementById('xod-themes').getAttribute('aria-labelledby')],
        };
      });
      let got = await info();
      eq(got.ids, THEME_IDS, 'one button per built-in theme, in order');
      eq(got.names, THEME_IDS.map((id) => LOCALES.en[`theme_${id}`]), 'the names in English');
      eq(got.label, LOCALES.en.theme, 'the label of the group');
      eq([got.checked, got.tab0, got.roles], [['default'], ['default'], ['radiogroup', ['radio'], 'xod-theme-label']], 'the chosen theme, the one Tab stop, the roles');

      await page.click('.xod-swatch[data-theme="neon"]');
      await sleep(150);
      eq(await page.evaluate(() => window.__xod.theme().id), 'neon', 'the theme after a click');
      eq(JSON.parse(await page.evaluate(() => localStorage.getItem('xod-settings'))).theme, 'neon', 'saved');
      got = await info();
      eq([got.checked, got.tab0], [['neon'], ['neon']], 'the chosen button and the Tab stop follow the choice');
      eq(await page.evaluate(() => getComputedStyle(document.getElementById('xod-chip')).backgroundColor), hexRgb(THEMES.get('neon').dark.bg), 'the chip is painted at once');

      // the arrow keys move and choose, like any group of radio buttons
      await page.focus('.xod-swatch[data-theme="neon"]');
      const key = async (k) => { await page.keyboard.press(k); await sleep(120); return page.evaluate(() => [window.__xod.theme().id, document.activeElement.dataset.theme]); };
      eq(await key('ArrowRight'), ['paper', 'paper'], 'ArrowRight');
      eq(await key('ArrowDown'), ['hourglass', 'hourglass'], 'ArrowDown');
      eq(await key('ArrowRight'), ['default', 'default'], 'after the last one comes the first');
      eq(await key('ArrowLeft'), ['hourglass', 'hourglass'], 'before the first comes the last');
      eq(await key('Home'), ['default', 'default'], 'Home');
      eq(await key('End'), ['hourglass', 'hourglass'], 'End');
      eq(await key('ArrowUp'), ['paper', 'paper'], 'ArrowUp');
      eq(await key('a'), ['paper', 'paper'], 'another key changes nothing');
      await page.evaluate(() => window.scrollTo(0, 0));
      const y0 = await page.evaluate(() => window.__pos());
      await key('ArrowDown');
      eq(await page.evaluate(() => window.__pos()), y0, 'the arrow keys do not scroll the page behind the sheet');

      await page.reload({ waitUntil: 'load' });
      await page.waitForFunction(() => window.__xod && window.__xod.state().ready, null, { timeout: 8000 });
      await sleep(300);
      eq(await page.evaluate(() => window.__xod.theme().id), 'hourglass', 'the choice after a reload');

      // the names follow the language; in a right-to-left language the left arrow goes forward
      await page.click('#xod-gear');
      await page.selectOption('#xod-lang', 'ar');
      await sleep(150);
      got = await info();
      eq(got.names, THEME_IDS.map((id) => LOCALES.ar[`theme_${id}`]), 'the names in Arabic');
      eq([got.label, got.checked], [LOCALES.ar.theme, ['hourglass']], 'the label in Arabic, the choice kept');
      await page.focus('.xod-swatch[data-theme="hourglass"]');
      eq(await key('ArrowLeft'), ['default', 'default'], 'right to left: ArrowLeft goes to the next one');
      eq(await key('ArrowRight'), ['hourglass', 'hourglass'], 'right to left: ArrowRight goes back');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('themes: a saved theme that does not exist, or a damaged value, shows the default theme', async () => {
    const { ctx, page, errors } = await openHome(browser);
    try {
      for (const bad of ['nope', 'NEON', ' neon', '__proto__', 'toString', 5, null, ['neon'], { id: 'neon' }]) {
        await page.evaluate((v) => localStorage.setItem('xod-settings', JSON.stringify({ lang: 'en', theme: v })), bad);
        await page.reload({ waitUntil: 'load' });
        await page.waitForFunction(() => window.__xod && window.__xod.state().ready, null, { timeout: 8000 });
        await sleep(120);
        const got = await page.evaluate(() => {
          const root = document.getElementById('xod-root');
          return {
            saved: window.__xod.state().settings.theme, id: window.__xod.theme().id, attr: root.getAttribute('data-theme'),
            extra: document.querySelectorAll('.xod-deco, .xod-scene').length, set: [...root.style].filter((n) => n !== '--xod-left' && n !== '--xod-width'),
          };
        });
        eq(got, { saved: 'default', id: 'default', attr: 'default', extra: 0, set: [] }, `a saved theme of ${JSON.stringify(bad)}`);
      }
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('themes: the panel enters with its theme\'s own motion; the default theme has none; "reduce motion" switches all of it off', async () => {
    const ENTER_OF = { calm: 'rise', midnight: 'rise', sand: 'pop', neon: 'pop', paper: 'rise', hourglass: 'pop' };
    for (const reduced of [false, true]) {
      const { ctx, page, errors } = await openHome(browser);
      try {
        if (reduced) await page.emulateMedia({ reducedMotion: 'reduce' });
        await spyAnimate(page);
        for (const id of THEME_IDS) {
          await page.evaluate((t) => { window.scrollTo(0, 0); window.__xod.set({ theme: t }); window.__anims.length = 0; }, id);
          await untilPanel(page, false);
          await gotoEnd(page, { wait: 200 });
          await untilPanel(page, true);
          const got = await page.evaluate(() => window.__anims.filter((a) => a.id === 'xod-gate'));
          const kind = ENTER_OF[id];
          if (!kind || reduced) { eq(got, [], `${id}${reduced ? ' with reduced motion' : ''}: no entrance motion`); }
          else {
            eq(got.length, 1, `${id}: one entrance`);
            eq([got[0].kf, got[0].dur], [THEMES.enterFrames(kind), 420], `${id}: the frames of "${kind}"`);
          }
          // the scenes: moving when motion is allowed, still when it is not
          const moving = await page.evaluate(() => [...document.querySelectorAll('.xod-scene, .xod-scene *')].flatMap((e) => e.getAnimations()).length);
          if (reduced) eq(moving, 0, `${id} with reduced motion: nothing in the scene may move`);
          else if (SCENE_OF[id] === 'hourglass' || SCENE_OF[id] === 'buddy') assert(moving > 0, `${id}: its scene should be moving`);
        }
        // and the panel ends up exactly where the default theme puts it
        const where = await page.evaluate(() => { const g = document.getElementById('xod-gate').getBoundingClientRect(); return [Math.round((g.left + g.right) / 2), Math.round(g.bottom)]; });
        await page.evaluate(() => window.__xod.set({ theme: 'default' }));
        await sleep(200);
        eq(await page.evaluate(() => { const g = document.getElementById('xod-gate').getBoundingClientRect(); return [Math.round((g.left + g.right) / 2), Math.round(g.bottom)]; }), where, 'the panel is centred and at the same height after the motion');
        noErrors(errors);
      } finally { await ctx.close(); }
    }
  });

  await test('themes: patterns and scenes — the right ones for each theme, plain shapes only, hidden from screen readers, never in the way of a click, gone when the theme changes', async () => {
    const PLACE = { buddy: 'peek', burst: 'overlay', hourglass: 'top' };
    const { ctx, page, errors } = await openHome(browser);
    try {
      await gotoEnd(page);
      await untilPanel(page, true);
      for (const id of [...THEME_IDS, 'default']) {
        await page.evaluate((t) => window.__xod.set({ theme: t }), id);
        await sleep(100);
        const got = await page.evaluate(() => {
          const gate = document.getElementById('xod-gate');
          const decos = [...document.querySelectorAll('.xod-deco')];
          const scenes = [...document.querySelectorAll('.xod-scene')];
          const all = [...decos, ...scenes].flatMap((n) => [n, ...n.querySelectorAll('*')]);
          const attrs = [];
          for (const n of all) for (const a of n.attributes) attrs.push([n.localName, a.name, a.value]);
          return {
            decos: decos.length, patterns: document.querySelectorAll('.xod-deco svg.xod-pattern').length, firstChild: !!decos[0] && gate.firstElementChild === decos[0],
            scenes: scenes.map((s) => [[...s.classList].find((c) => /^xod-scene-/.test(c)), s.getAttribute('data-place'), s.getAttribute('aria-hidden'), getComputedStyle(s).pointerEvents]),
            particles: document.querySelectorAll('.xod-bp').length,
            moving: scenes.flatMap((s) => [s, ...s.querySelectorAll('*')]).flatMap((e) => e.getAnimations()).length,
            tags: [...new Set(all.map((n) => n.localName))].sort(), attrs,
          };
        });
        const pattern = PATTERN_OF[id];
        const scene = SCENE_OF[id];
        eq([got.decos, got.patterns], [pattern ? 1 : 0, pattern ? 1 : 0], `${id}: the pattern`);
        if (pattern) assert(got.firstChild, `${id}: the pattern must sit behind everything else on the panel`);
        eq(got.scenes, scene ? [[`xod-scene-${scene}`, PLACE[scene], 'true', 'none']] : [], `${id}: the scene`);
        eq(got.particles, id === 'neon' ? 16 : 0, `${id}: confetti pieces`);
        if (scene) assert(got.moving > 0, `${id}: the scene should be moving`);
        // plain shapes only: nothing that loads, links, runs or styles anything
        const allowed = ['circle', 'defs', 'div', 'ellipse', 'g', 'path', 'pattern', 'rect', 'span', 'svg'];
        assert(got.tags.every((t) => allowed.includes(t)), `${id}: unexpected elements ${got.tags.join(',')}`);
        for (const [tag, name, value] of got.attrs) {
          assert(!/^on/i.test(name) && !/^(href|xlink:href|src|srcset|action|formaction)$/i.test(name), `${id}: <${tag} ${name}> must not be there`);
          assert(!/javascript:|data:|<|>/i.test(value), `${id}: <${tag} ${name}="${value}"> looks like a script or markup`);
          if (/url\(/i.test(value)) assert(/^url\(#xod-pat-\d+\)$/.test(value), `${id}: <${tag} ${name}="${value}"> may only point at the pattern inside the page`);
          if (name === 'style') assert(/^(--[a-z-]+:\s*[#0-9a-z.\-%\s]+;\s*)+$/i.test(value), `${id}: the style of <${tag}> may only hold custom properties: ${value}`);
        }
      }
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('themes: the creature watches the pointer only while the panel is on screen; no other theme listens to the pointer; scenes cost no script time while idle', async () => {
    const { ctx, page, errors } = await openHome(browser, { settings: { theme: 'sand' } });
    try {
      const listening = () => page.evaluate(() => window.__xod.theme().pointer);
      eq(await listening(), false, 'no panel yet: not listening');
      await gotoEnd(page);
      await untilPanel(page, true);
      eq(await listening(), true, 'panel on screen: listening');
      const look = async (x, y) => {
        await page.mouse.move(x, y);
        await sleep(120);
        return page.evaluate(() => { const s = document.querySelector('.xod-scene-buddy').style; return [parseFloat(s.getPropertyValue('--lx')), parseFloat(s.getPropertyValue('--ly'))]; });
      };
      const left = await look(40, 300);
      const right = await look(1240, 300);
      assert(left[0] < -0.5 && right[0] > 0.5, `the eyes should follow the pointer: ${JSON.stringify([left, right])}`);
      assert([...left, ...right].every((n) => Math.abs(n) <= 2.7), `the eyes stay in their sockets: ${JSON.stringify([left, right])}`);
      // moving the pointer around does not wake the page's own update loop
      const t0 = await page.evaluate(() => window.__xod.ticks());
      for (let k = 0; k < 25; k++) { await page.mouse.move(100 + k * 40, 200 + (k % 5) * 30); await sleep(30); }
      await sleep(1500);
      assert((await page.evaluate(() => window.__xod.ticks())) - t0 <= 2, 'moving the pointer made the page run its update loop');
      for (const other of ['calm', 'neon', 'hourglass', 'default']) {
        await page.evaluate((t) => window.__xod.set({ theme: t }), other);
        eq(await listening(), false, `${other}: has no creature, must not listen`);
      }
      await page.evaluate(() => window.__xod.set({ theme: 'sand' }));
      eq(await listening(), true, 'listening again with the creature back');
      await page.click('#xod-more');
      await until(page, () => window.__mock.info().items >= 40);
      await untilPanel(page, false);
      eq(await listening(), false, 'the panel is gone: not listening');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('themes: while X\'s own dialog hides the interface the creature does not watch the pointer, and "the pointer is on the button" cannot outlive the panel', async () => {
    const { ctx, page, errors } = await openHome(browser, { settings: { theme: 'sand' } });
    try {
      const listening = () => page.evaluate(() => window.__xod.theme().pointer);
      const rootDisplay = () => page.evaluate(() => getComputedStyle(document.getElementById('xod-root')).display);
      await gotoEnd(page);
      await untilPanel(page, true);
      eq(await listening(), true, 'panel on screen: listening');
      await page.evaluate(() => { window.__dlg = window.__mock.openModal(); });
      await until(page, () => getComputedStyle(document.getElementById('xod-root')).display === 'none');
      eq(await listening(), false, 'a dialog hides the interface: nothing to look at, so not listening');
      await page.evaluate(() => window.__dlg.remove());
      await until(page, () => getComputedStyle(document.getElementById('xod-root')).display !== 'none');
      eq([await rootDisplay() !== 'none', await listening()], [true, true], 'the dialog is gone: the interface and the listening are back');
      // the "pointer is on the button" mark goes with the panel, even when the browser never reports that the pointer left
      await page.click('#xod-more');
      await until(page, () => window.__mock.info().items >= 40);
      await untilPanel(page, false);
      await page.evaluate(() => document.getElementById('xod-gate').classList.add('xod-hot'));
      await page.evaluate(() => window.__xod.tick());
      eq(await page.evaluate(() => document.getElementById('xod-gate').classList.contains('xod-hot')), false, 'the hover mark is dropped while the panel is away');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('themes: in a right-to-left language the creature sits at the other end of the panel', async () => {
    for (const [lang, side] of [['en', 'right'], ['ar', 'left']]) {
      const { ctx, page, errors } = await openHome(browser, { settings: { theme: 'sand', lang } });
      try {
        await gotoEnd(page);
        await untilPanel(page, true);
        const g = await page.evaluate(() => {
          const s = document.querySelector('.xod-scene-buddy').getBoundingClientRect();
          const p = document.getElementById('xod-gate').getBoundingClientRect();
          return { mid: (s.left + s.right) / 2, gateMid: (p.left + p.right) / 2, inside: s.left >= p.left && s.right <= p.right };
        });
        assert(side === 'right' ? g.mid > g.gateMid : g.mid < g.gateMid, `${lang}: the creature should be on the ${side} (${JSON.stringify(g)})`);
        assert(g.inside, `${lang}: the creature should stay within the panel's width`);
        noErrors(errors);
      } finally { await ctx.close(); }
    }
  });

  await test('themes: fail-open — a painting error shows the default look and everything keeps working; missing theme files take away only the themes', async () => {
    // 1) painting throws
    {
      const { ctx, page, server, errors } = await openHome(browser, { query: '?theme=light' });
      try {
        await gotoEnd(page);
        await untilPanel(page, true);
        await page.evaluate(() => { window.__xodThemes.resolve = () => { throw new Error('boom'); }; });
        await page.evaluate(() => window.__xod.set({ theme: 'neon' }));
        await sleep(150);
        const got = await page.evaluate(() => {
          const root = document.getElementById('xod-root');
          return { attr: root.getAttribute('data-theme'), extra: document.querySelectorAll('.xod-deco, .xod-scene').length, set: [...root.style].filter((n) => n !== '--xod-left' && n !== '--xod-width'), bg: getComputedStyle(document.getElementById('xod-chip')).backgroundColor };
        });
        eq(got, { attr: 'default', extra: 0, set: [], bg: 'rgb(255, 255, 255)' }, 'after a painting error');
        await page.click('#xod-more');
        await until(page, () => window.__mock.info().items >= 40);
        eq(cursorReqs(server).length, 1, 'the button still releases one page');
        noErrors(errors);
      } finally { await ctx.close(); }
    }
    // 2) themes.js and scenes.js are missing
    {
      const { ctx, page, server, errors } = await openHome(browser, { noThemes: true, settings: { theme: 'neon' } });
      try {
        await gotoEnd(page);
        await untilPanel(page, true);
        eq(await page.evaluate(() => [typeof window.__xodThemes, document.querySelectorAll('.xod-swatch').length, document.querySelectorAll('.xod-deco, .xod-scene').length, document.getElementById('xod-root').getAttribute('data-theme')]), ['undefined', 0, 0, null], 'without the theme files');
        await page.click('#xod-gate-settings');
        assert(await page.evaluate(() => document.getElementById('xod-themes') === null), 'no picker without the theme files');
        await page.click('#xod-close');
        await page.click('#xod-more');
        await until(page, () => window.__mock.info().items >= 40);
        eq(cursorReqs(server).length, 1, 'the button still releases one page');
        noErrors(errors);
      } finally { await ctx.close(); }
    }
    // 3) only scenes.js is missing: colours and shapes still work, there is just nothing to draw
    {
      const { ctx, page, errors } = await openHome(browser, { noScenes: true, settings: { theme: 'sand' }, query: '?theme=light' });
      try {
        await gotoEnd(page);
        await untilPanel(page, true);
        const got = await page.evaluate(() => [typeof window.__xodScenes, document.querySelectorAll('.xod-deco, .xod-scene').length, getComputedStyle(document.getElementById('xod-gate')).backgroundColor, document.querySelectorAll('.xod-swatch').length]);
        eq(got, ['undefined', 0, hexRgb(THEMES.get('sand').light.bg), THEME_IDS.length], 'without scenes.js');
        noErrors(errors);
      } finally { await ctx.close(); }
    }
  });

  await test('themes: texts and decorations fit a 320px phone in every theme and every language — panel, picker, room above the last post', async () => {
    const { ctx, page, errors } = await openHome(browser, { mobile: true, viewport: { width: 320, height: 700 } });
    try {
      await gotoEnd(page);
      for (const id of THEME_IDS) {
        await page.evaluate((t) => window.__xod.set({ theme: t }), id);
        for (const code of Object.keys(LOCALES)) {
          await page.evaluate((c) => window.__xod.set({ lang: c }), code);
          await sleep(60);
          await page.evaluate(() => document.getElementById('xod-sheet').classList.add('xod-open'));
          const got = await page.evaluate(() => {
            const rect = (el) => el.getBoundingClientRect();
            const gate = rect(document.getElementById('xod-gate'));
            const sheet = rect(document.getElementById('xod-sheet'));
            const clipped = (el) => el.scrollWidth > el.clientWidth + 1;
            const scenes = [...document.querySelectorAll('.xod-scene[data-place="top"], .xod-scene[data-place="peek"]')].map((s) => rect(s));
            const swatches = [...document.querySelectorAll('.xod-swatch')];
            return {
              panelInside: gate.left >= 0 && gate.right <= innerWidth,
              panelClipped: [document.getElementById('xod-more'), document.querySelector('#xod-gate .xod-hint'), document.querySelector('#xod-gate .xod-title')].some(clipped),
              sideways: document.documentElement.scrollWidth > innerWidth,
              room: innerHeight - gate.top,                                                  // how far up from the bottom of the screen the panel reaches
              spacer: document.getElementById('xod-spacer').offsetHeight,                    // the room kept free under the last post
              scenesInside: scenes.every((s) => s.left >= 0 && s.right <= innerWidth),
              peekRoom: document.querySelector('.xod-scene[data-place="peek"]') ? innerHeight - document.querySelector('.xod-scene[data-place="peek"]').getBoundingClientRect().top : 0,
              namesClipped: swatches.some((b) => clipped(b.querySelector('.xod-sw-name'))),
              swatchesInside: swatches.every((b) => { const r = rect(b); return r.left >= sheet.left - 1 && r.right <= sheet.right + 1; }),
              sheetInside: sheet.left >= -1 && sheet.right <= innerWidth + 1,
            };
          });
          await page.evaluate(() => document.getElementById('xod-sheet').classList.remove('xod-open'));
          const at = `${id}/${code}`;
          assert(got.panelInside && !got.panelClipped && !got.sideways, `${at}: the panel does not fit at 320px: ${JSON.stringify(got)}`);
          assert(got.room <= got.spacer, `${at}: the panel reaches ${Math.round(got.room)}px up from the bottom of the screen, more than the ${got.spacer}px kept free under the last post`);
          assert(got.peekRoom <= got.spacer, `${at}: the creature on the panel's edge reaches ${Math.round(got.peekRoom)}px up, more than the ${got.spacer}px kept free under the last post`);
          assert(got.scenesInside, `${at}: a scene leaves the screen`);
          assert(!got.namesClipped && got.swatchesInside && got.sheetInside, `${at}: the theme picker does not fit at 320px: ${JSON.stringify(got)}`);
        }
      }
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  /* ───────── themes: the person's own, in the page ───────── */

  const shown = (page, sel) => page.evaluate((s) => { const e = document.querySelector(s); return !!e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden'; }, sel);
  const stored = (page, key) => page.evaluate((k) => { const v = localStorage.getItem(k); return v === null ? null : JSON.parse(v); }, key);
  const pickerOf = (page) => page.evaluate(() => {
    const sw = [...document.querySelectorAll('.xod-swatch')];
    return { ids: sw.map((b) => b.dataset.theme), names: sw.map((b) => b.querySelector('.xod-sw-name').textContent), checked: sw.filter((b) => b.getAttribute('aria-checked') === 'true').map((b) => b.dataset.theme) };
  });
  const ownCode = (over = {}) => JSON.stringify({ ...ownBase(), ...over });
  const reloadReady = async (page) => {
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => window.__xod && window.__xod.state().ready, null, { timeout: 8000 });
    await sleep(300);
  };
  const codeSays = (page) => page.evaluate(() => [document.getElementById('xod-code-msg').textContent, document.getElementById('xod-code-msg').classList.contains('xod-bad')]);
  const importCode = async (page, text) => { await page.fill('#xod-code', text); await page.click('#xod-code-add'); await sleep(120); };

  await test('themes: my themes, import — pasted code or a chosen file is checked, a refusal says why, an accepted theme is chosen at once, listed after the built-in ones and kept after a reload', async () => {
    const { ctx, page, errors } = await openHome(browser, { query: '?theme=light' });
    try {
      await page.click('#xod-gear');
      await page.click('#xod-th-import');
      eq([await shown(page, '#xod-studio'), await shown(page, '#xod-lang'), await shown(page, '#xod-themes'), await shown(page, '#xod-code')], [true, false, false, true], 'the import panel replaces the settings');
      eq(await page.evaluate(() => { const c = document.getElementById('xod-code'); return [document.activeElement.className, c.readOnly, c.value, document.querySelector('.xod-st-title').textContent, document.getElementById('xod-studio').getAttribute('aria-label')]; }),
        ['xod-st-title', false, '', LOCALES.en.thImport, LOCALES.en.thImport], 'it opens empty, with the focus on its title');
      eq([await shown(page, '#xod-code-pick'), await shown(page, '#xod-code-add'), await shown(page, '#xod-code-copy'), await shown(page, '#xod-code-save'), await shown(page, '#xod-code-back')], [true, true, false, false, true], 'the buttons of the import panel');

      await importCode(page, '');
      eq(await codeSays(page), [LOCALES.en.codeEmpty, true], 'nothing to read');
      await importCode(page, 'not json');
      eq(await codeSays(page), [LOCALES.en.codeJson, true], 'not JSON');
      await importCode(page, 'x'.repeat(THEMES.CODE_MAX + 1));
      eq(await codeSays(page), [LOCALES.en.codeBig, true], 'too long');
      await importCode(page, ownCode({ light: { ...ownBase().light, fg: '#cccccc' } }));
      let says = await codeSays(page);
      assert(says[0].startsWith(LOCALES.en.codeBad) && /hard to read/.test(says[0]) && says[1], `an unreadable theme is refused with the reason: ${says[0]}`);
      await importCode(page, ownCode({ name: '<img src=x onerror=alert(1)>' }));
      says = await codeSays(page);
      assert(says[0].startsWith(LOCALES.en.codeBad) && says[1], `markup in a name is refused: ${says[0]}`);
      await page.fill('#xod-code', 'x');
      eq(await codeSays(page), ['', false], 'the message goes as soon as the text is changed');
      eq([await stored(page, 'xod-themes'), (await pickerOf(page)).ids, await shown(page, '#xod-studio')], [null, THEME_IDS, true], 'refused: nothing is kept, the panel stays for another try');

      // accepted
      await importCode(page, ownCode());
      eq([await shown(page, '#xod-studio'), await shown(page, '#xod-themes')], [false, true], 'accepted: back to the settings');
      let p = await pickerOf(page);
      eq([p.ids, p.checked, p.names[p.names.length - 1]], [[...THEME_IDS, 'mine'], ['mine'], 'Mine'], 'listed after the built-in themes, and chosen at once');
      eq(await page.textContent('#xod-th-msg'), LOCALES.en.codeAdded, 'the person is told');
      const kept = await stored(page, 'xod-themes');
      eq([kept.v, kept.list.map((t) => t.id), (await stored(page, 'xod-settings')).theme], [1, ['mine'], 'mine'], 'kept under its own key; the settings name it');
      eq(await page.evaluate(() => [window.__xod.theme().id, getComputedStyle(document.getElementById('xod-switch')).backgroundColor, document.getElementById('xod-root').getAttribute('data-theme')]), ['mine', hexRgb('#aa2255'), 'mine'], 'painted at once');

      // the same code again is a second theme with a free id
      await page.click('#xod-th-import');
      await importCode(page, ownCode());
      p = await pickerOf(page);
      eq([p.ids.slice(-2), p.names.slice(-2), p.checked], [['mine', 'mine-2'], ['Mine', 'Mine'], ['mine-2']], 'the same code again');

      // a file: read into the box and checked the same way
      await page.click('#xod-th-import');
      await page.setInputFiles('#xod-code-file', { name: 'filed.json', mimeType: 'application/json', buffer: Buffer.from(ownCode({ id: 'filed', name: 'Filed' })) });
      await sleep(400);
      eq((await pickerOf(page)).ids.slice(-1), ['filed'], 'a chosen file');
      await page.click('#xod-th-import');
      await page.setInputFiles('#xod-code-file', { name: 'big.json', mimeType: 'application/json', buffer: Buffer.alloc(70 * 1024, 32) });
      await sleep(300);
      eq([await page.inputValue('#xod-code'), await codeSays(page)], ['', [LOCALES.en.codeBig, true]], 'a file that is too big is not even read');
      await page.setInputFiles('#xod-code-file', { name: 'x.json', mimeType: 'application/json', buffer: Buffer.from('MZ\u0000\u0001 not a theme') });
      await sleep(300);
      eq(await codeSays(page), [LOCALES.en.codeJson, true], 'a file that is not a theme');
      await page.click('#xod-code-back');
      eq(await page.evaluate(() => [document.activeElement.id, document.getElementById('xod-studio').hidden, document.getElementById('xod-lang').hidden]), ['xod-th-import', true, false], 'Cancel: back to the settings, the focus on the button that opened the panel');

      await reloadReady(page);
      eq(await page.evaluate(() => [window.__xod.custom().map((t) => t.id), window.__xod.theme().id]), [['mine', 'mine-2', 'filed'], 'filed'], 'kept after a reload');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('themes: my themes, export — the chosen theme as a code that is copied or saved as a file, and that imports again as a theme that looks the same', async () => {
    const { ctx, page, errors } = await openHome(browser, { query: '?theme=light', settings: { theme: 'neon' } });
    try {
      await page.click('#xod-gear');
      await page.click('#xod-th-export');
      const want = THEMES.exportCode(THEMES.get('neon'));
      eq(await page.evaluate(() => { const c = document.getElementById('xod-code'); return [c.readOnly, c.value, document.getElementById('xod-studio').getAttribute('aria-label'), document.getElementById('xod-code-copy').textContent]; }),
        [true, want, LOCALES.en.thExport, LOCALES.en.copy], 'the code of the chosen theme, read only');
      eq([await shown(page, '#xod-code-pick'), await shown(page, '#xod-code-add'), await shown(page, '#xod-code-copy'), await shown(page, '#xod-code-save'), await shown(page, '#xod-code-back')], [false, false, true, true, true], 'the buttons of the export panel');
      eq(await page.textContent('#xod-code-back'), LOCALES.en.close, 'the way out is called Close');
      await page.click('#xod-code-copy');
      eq(await page.evaluate(() => navigator.clipboard.readText()), want, 'copied');
      eq(await page.textContent('#xod-code-copy'), LOCALES.en.copied, 'the button says so');
      const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#xod-code-save')]);
      eq(dl.suggestedFilename(), 'neon.json', 'the file name');
      eq(fs.readFileSync(await dl.path(), 'utf8'), want, 'the file holds the same text');
      eq(await page.evaluate(() => document.querySelectorAll('#xod-root a').length), 0, 'the link that starts the download is not left behind');
      await sleep(1700);
      eq(await page.textContent('#xod-code-copy'), LOCALES.en.copy, 'the copy button is itself again');
      await page.click('#xod-code-back');
      eq(await page.evaluate(() => [document.activeElement.id, document.getElementById('xod-studio').hidden]), ['xod-th-export', true], 'back to the settings, the focus on the button');

      // a built-in theme that is chosen again and again exports the same; one of mine exports with its own id
      const look = () => page.evaluate(() => document.getElementById('xod-root').style.cssText);
      const neonLook = await look();
      await page.click('#xod-th-import');
      await importCode(page, want);
      const p = await pickerOf(page);
      eq([p.ids.slice(-1), p.names.slice(-1), p.checked], [['neon-2'], ['Neon'], ['neon-2']], 'the code comes back as a theme of its own');
      eq(await look(), neonLook, 'and it looks the same as the one it was made from');
      await page.click('#xod-th-export');
      eq(JSON.parse(await page.inputValue('#xod-code')).id, 'neon-2', 'one of mine exports with its own id');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('themes: my themes, the editor — starts as a copy of the chosen theme, shows every change at once, refuses a theme that is hard to read, saves, saves as new, changes in place, deletes', async () => {
    const { ctx, page, errors } = await openHome(browser, { query: '?theme=dark', settings: { theme: 'sand' } });
    try {
      await spyAnimate(page);
      await page.click('#xod-gear');
      await page.click('#xod-th-custom');
      await sleep(150);
      const sand = THEMES.get('sand');
      const keys = THEMES.COLOR_KEYS;
      const info = () => page.evaluate(() => {
        const cs = (sel) => getComputedStyle(document.querySelector(sel));
        const val = (id) => document.getElementById(id).value;
        const studio = window.__xod.studio();
        const scene = document.querySelector('#xod-prev .xod-scene');
        const on = (id) => document.getElementById(id).getClientRects().length > 0;
        return {
          view: studio.view, editId: studio.editId, shade: studio.shade, name: val('xod-ed-name'),
          fields: ['mode', 'radius', 'shadow', 'pattern', 'scene', 'enter'].map((k) => val(`xod-ed-${k}`)),
          shadeBox: document.querySelector('.xod-seg-box').getClientRects().length > 0,
          pressed: [...document.querySelectorAll('.xod-seg')].filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.dataset.shade),
          pickers: ['bg', 'fg', 'muted', 'border', 'soft', 'accent', 'accentFg'].map((k) => val(`xod-c-${k}`)),
          hexes: [...document.querySelectorAll('.xod-hex')].map((i) => i.value),
          prev: { bg: cs('#xod-prev').backgroundColor, title: cs('#xod-prev .xod-title').color, btn: cs('#xod-prev .xod-pbtn').backgroundColor, deco: document.querySelectorAll('#xod-prev .xod-deco svg').length, scene: scene ? scene.dataset.place : null, peek: document.getElementById('xod-prev-wrap').classList.contains('xod-has-peek') },
          read: [document.querySelector('#xod-ed-read .xod-label').textContent, [...document.querySelectorAll('.xod-read li')].map((li) => li.textContent)],
          saveOff: document.getElementById('xod-ed-save').disabled, msg: document.getElementById('xod-ed-msg').textContent,
          buttons: ['xod-ed-save', 'xod-ed-copy', 'xod-ed-delete', 'xod-ed-cancel'].map(on),
        };
      });

      // what the editor starts with
      let g = await info();
      eq([g.view, g.editId, g.shade, g.name], ['edit', null, 'dark', 'Sand 2'], 'a new theme that starts as a copy of the chosen one, in the shade X is in');
      eq(g.fields, ['auto', 'round', 'soft', 'waves', 'buddy', 'pop'], 'the fields of Sand');
      eq([g.shadeBox, g.pressed, g.hexes, g.pickers], [true, ['dark'], keys.map((k) => sand.dark[k]), keys.map((k) => sand.dark[k])], 'the dark palette, in the colour pickers and in the hex fields');
      eq(g.prev, { bg: hexRgb(sand.dark.bg), title: hexRgb(sand.dark.fg), btn: hexRgb(sand.dark.accent), deco: 1, scene: 'peek', peek: true }, 'the preview is painted with the working copy, pattern and creature included');
      eq([g.read, g.saveOff, g.msg, g.buttons], [[`${LOCALES.en.edRead} ✓`, []], false, '', [true, false, false, true]], 'easy to read: nothing listed, Save is on; a new theme has Save and Cancel only');
      eq(await page.evaluate(() => [...document.querySelectorAll('#xod-studio label[for]')].filter((l) => !document.getElementById(l.getAttribute('for'))).length), 0, 'every label points at its field');
      eq(await page.evaluate(() => [document.getElementById('xod-prev-wrap').getAttribute('aria-hidden'), document.querySelector('.xod-hex').getAttribute('aria-label'), document.getElementById('xod-studio').getAttribute('role')]), ['true', `${LOCALES.en.c_bg} #rrggbb`, 'group'], 'the preview is only for the eyes; the fields are named');

      // every change shows at once; a colour that makes the text hard to read stops the saving
      await page.fill('#xod-c-bg', '#ff0000');
      await sleep(80);
      g = await info();
      eq([g.hexes[0], g.pickers[0], g.prev.bg], ['#ff0000', '#ff0000', 'rgb(255, 0, 0)'], 'the colour reaches the hex field and the preview');
      eq([g.read[0], g.saveOff, g.msg], [LOCALES.en.edRead, true, LOCALES.en.edReadBad], 'hard to read: the list is open, Save is off, and the reason is said');
      assert(g.read[1].some((t) => t.startsWith(`✕ ${LOCALES.en.o_dark} · ${LOCALES.en.c_fg} · ${LOCALES.en.c_bg} `) && /\d+\.\d \/ \d/.test(t)), `a line for the text on the background: ${JSON.stringify(g.read[1])}`);
      await page.evaluate(() => document.getElementById('xod-ed-save').click());
      await sleep(100);
      eq([await stored(page, 'xod-themes'), await shown(page, '#xod-studio')], [null, true], 'a click on the switched-off Save does nothing');
      await page.fill('.xod-hex[data-color="bg"]', 'zz');
      eq(await page.evaluate(() => [document.querySelector('.xod-hex[data-color="bg"]').getAttribute('aria-invalid'), document.getElementById('xod-c-bg').value]), ['true', '#ff0000'], 'half typed: marked, and the colour in use stays');
      await page.fill('.xod-hex[data-color="bg"]', '221b13');                                   // no # needed
      await sleep(80);
      g = await info();
      eq([g.pickers[0], g.prev.bg, g.read[0], g.saveOff], [sand.dark.bg, hexRgb(sand.dark.bg), `${LOCALES.en.edRead} ✓`, false], 'typed hex code: readable again');
      await page.fill('.xod-hex[data-color="fg"]', '#fa0');
      await sleep(60);
      eq((await info()).pickers[1], '#ffaa00', 'a short hex code is written out in full');
      await page.fill('.xod-hex[data-color="fg"]', '#12');
      await page.focus('#xod-ed-name');
      eq(await page.inputValue('.xod-hex[data-color="fg"]'), '#ffaa00', 'leaving a half typed field puts the colour in use back');
      await page.fill('#xod-c-fg', sand.dark.fg);

      // modes and shades
      await page.selectOption('#xod-ed-mode', 'light');
      g = await info();
      eq([g.shade, g.shadeBox, g.hexes, g.prev.bg], ['light', false, keys.map((k) => sand.light[k]), hexRgb(sand.light.bg)], 'one palette on show: the light one');
      await page.selectOption('#xod-ed-mode', 'auto');
      g = await info();
      eq([g.shade, g.shadeBox], ['light', true], 'both again; the shade that was shown is kept');
      await page.click('.xod-seg[data-shade="dark"]');
      g = await info();
      eq([g.shade, g.pressed, g.hexes[0], g.prev.bg], ['dark', ['dark'], sand.dark.bg, hexRgb(sand.dark.bg)], 'the shade switch');

      // pattern, scene, corners, shadow, entrance
      const draft = () => page.evaluate(() => window.__xod.studio().draft);
      await page.selectOption('#xod-ed-pattern', 'stars');
      eq((await draft()).pattern, { type: 'stars', color: 'muted', opacity: 0.09, scale: 1.4 }, 'another pattern keeps the strength and the size');
      await page.selectOption('#xod-ed-pattern', 'none');
      g = await info();
      eq([g.prev.deco, g.fields[3], (await draft()).pattern], [0, 'none', null], 'no pattern');
      await page.selectOption('#xod-ed-pattern', 'waves');
      eq([(await draft()).pattern, (await info()).prev.deco], [{ type: 'waves', color: 'muted', opacity: 0.09, scale: 1.4 }, 1], 'switched off and on again: its settings come back');
      await page.selectOption('#xod-ed-scene', 'none');
      g = await info();
      eq([g.prev.scene, g.prev.peek], [null, false], 'no scene: nothing on the preview, no room kept for a creature');
      await page.selectOption('#xod-ed-scene', 'hourglass');
      eq([(await info()).prev.scene, (await info()).prev.peek], ['top', false], 'the hourglass sits on top');
      await page.selectOption('#xod-ed-scene', 'burst');
      eq((await info()).prev.scene, 'overlay', 'the confetti');
      await page.selectOption('#xod-ed-radius', 'sharp');
      await page.selectOption('#xod-ed-shadow', 'glow');
      const vars = THEMES.resolve(THEMES.themeOf(await draft()), true).vars;
      eq(await page.evaluate(() => getComputedStyle(document.getElementById('xod-prev')).borderTopLeftRadius), vars['--xod-r-panel'], 'the corners of the preview are the ones the theme will paint');
      assert(await page.evaluate(() => getComputedStyle(document.getElementById('xod-prev')).boxShadow !== 'none'), 'a glow around the preview');
      await page.selectOption('#xod-ed-shadow', 'none');
      eq(await page.evaluate(() => getComputedStyle(document.getElementById('xod-prev')).boxShadow), 'none', 'no shadow');
      await page.evaluate(() => { window.__anims = []; });
      await page.selectOption('#xod-ed-enter', 'rise');
      const anims = await page.evaluate(() => window.__anims.filter((a) => a.id === 'xod-prev'));
      assert(anims.length === 1 && !JSON.stringify(anims[0].kf).includes('translateX') && JSON.stringify(anims[0].kf).includes('translateY'), `the preview plays the entrance, without the centring of the real panel: ${JSON.stringify(anims)}`);
      await page.selectOption('#xod-ed-enter', 'none');
      eq(await page.evaluate(() => window.__anims.filter((a) => a.id === 'xod-prev').length), 1, 'no motion: nothing plays');

      // the name
      await page.fill('#xod-ed-name', '');
      eq([(await info()).saveOff, await page.getAttribute('#xod-ed-name', 'aria-invalid')], [true, 'true'], 'no name: no saving');
      await page.fill('#xod-ed-name', 'Zed<>\u202e');
      eq(await page.inputValue('#xod-ed-name'), 'Zed', 'what a name may not hold is taken out as it is typed');

      // save: a new theme, chosen
      await page.click('#xod-ed-save');
      await sleep(250);
      eq(await page.evaluate(() => [document.getElementById('xod-studio').hidden, window.__xod.custom().map((t) => [t.id, t.name]), window.__xod.theme().id, document.getElementById('xod-root').getAttribute('data-theme')]), [true, [['zed', 'Zed']], 'zed', 'zed'], 'saved: back to the settings, the new theme chosen');
      let list = (await stored(page, 'xod-themes')).list;
      assert(THEMES.validate(list[0], { strict: true }).ok && !('author' in list[0]) && !('license' in list[0]), `what is kept is a valid theme without the author of the one it was copied from: ${JSON.stringify(list[0]).slice(0, 200)}`);
      eq([list[0].radius, list[0].shadow, list[0].scene, list[0].pattern, list[0].motion], ['sharp', 'none', { type: 'burst', color: 'accent', speed: 1 }, { type: 'waves', color: 'muted', opacity: 0.09, scale: 1.4 }, { enter: 'none' }], 'every field that was changed');
      eq(await page.evaluate(() => getComputedStyle(document.getElementById('xod-chip')).backgroundColor), hexRgb(sand.dark.bg), 'the chip wears it');

      // one of mine: changed in place, saved as a new one, deleted
      await page.click('#xod-th-custom');
      g = await info();
      eq([g.editId, g.name, g.buttons], ['zed', 'Zed', [true, true, true, true]], 'one of mine: changed in place; Save as new and Delete are there');
      await page.fill('#xod-c-accent', '#66ccff');
      await page.click('#xod-ed-save');
      await sleep(250);
      list = (await stored(page, 'xod-themes')).list;
      eq([list.map((t) => t.id), list[0].dark.accent], [['zed'], '#66ccff'], 'saved over the same theme');
      eq(await page.evaluate(() => getComputedStyle(document.getElementById('xod-switch')).backgroundColor), hexRgb('#66ccff'), 'painted again at once');
      await page.click('#xod-th-custom');
      await page.click('#xod-ed-copy');
      await sleep(250);
      list = (await stored(page, 'xod-themes')).list;
      eq([list.map((t) => [t.id, t.name]), (await stored(page, 'xod-settings')).theme], [[['zed', 'Zed'], ['zed-2', 'Zed 2']], 'zed-2'], 'saved as new: the name is made different, the copy is chosen');

      await page.click('#xod-th-custom');
      await page.click('#xod-ed-delete');
      eq([await page.textContent('#xod-ed-delete'), await page.evaluate(() => window.__xod.custom().length)], [LOCALES.en.edDeleteSure, 2], 'the first press only asks');
      await page.fill('#xod-ed-name', 'Zed 2b');
      eq(await page.textContent('#xod-ed-delete'), LOCALES.en.edDelete, 'changing anything takes the question back');
      await page.click('#xod-ed-delete');
      await sleep(4300);
      eq([await page.textContent('#xod-ed-delete'), await page.evaluate(() => window.__xod.custom().length)], [LOCALES.en.edDelete, 2], 'the question lapses after a few seconds');
      await page.click('#xod-ed-delete');
      await page.click('#xod-ed-delete');
      await sleep(250);
      p = await pickerOf(page);
      eq([p.ids, p.checked, (await stored(page, 'xod-themes')).list.map((t) => t.id), (await stored(page, 'xod-settings')).theme], [[...THEME_IDS, 'zed'], ['default'], ['zed'], 'default'], 'deleted: the default theme is chosen again');

      // cancel, and a working copy that survives closing the sheet
      await page.click('#xod-th-custom');
      await page.fill('#xod-ed-name', 'Draft one');
      await page.click('#xod-close');
      await page.click('#xod-gear');
      g = await info();
      eq([g.view, g.name], ['edit', 'Draft one'], 'closing the sheet keeps the working copy');
      await page.click('#xod-ed-cancel');
      eq(await page.evaluate(() => [window.__xod.studio(), document.getElementById('xod-studio').hidden, window.__xod.custom().map((t) => t.id), document.activeElement.id]), [null, true, ['zed'], 'xod-th-custom'], 'cancel: nothing is saved, the focus goes back to the button');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('themes: my themes keep to the limit of 12 — import, Customize and Save as new say so instead of adding a 13th, and a stored list that is longer is cut', async () => {
    const { ctx, page, errors } = await openHome(browser, { query: '?theme=light' });
    try {
      const twelve = Array.from({ length: 12 }, (_, i) => ({ ...ownBase(), id: `t${i}`, name: `T${i}` }));
      const more = Array.from({ length: 8 }, (_, i) => ({ ...ownBase(), id: `x${i}`, name: `X${i}` }));
      await page.evaluate((v) => localStorage.setItem('xod-themes', v), JSON.stringify({ v: 1, list: [...twelve, ...more] }));
      await reloadReady(page);
      eq((await pickerOf(page)).ids, [...THEME_IDS, ...twelve.map((t) => t.id)], 'a stored list that is too long is cut to the limit');
      const full = LOCALES.en.codeFull.replace('{n}', '12');
      await page.click('#xod-gear');
      await page.click('#xod-th-import');
      await importCode(page, ownCode());
      eq(await codeSays(page), [full, true], 'import: the limit is named');
      await page.click('#xod-code-back');
      await page.click('#xod-th-custom');                                                        // a copy of a built-in theme would be the 13th
      eq(await page.evaluate(() => [document.getElementById('xod-ed-save').disabled, document.getElementById('xod-ed-msg').textContent]), [true, full], 'a copy of a built-in theme cannot be saved');
      await page.click('#xod-ed-cancel');
      await page.click('.xod-swatch[data-theme="t3"]');
      await page.click('#xod-th-custom');
      eq(await page.evaluate(() => [document.getElementById('xod-ed-save').disabled, document.getElementById('xod-ed-copy').disabled, document.getElementById('xod-ed-msg').textContent]), [false, true, ''], 'one of mine can be changed in place but not copied');
      await page.click('#xod-ed-delete');
      await page.click('#xod-ed-delete');
      await sleep(250);
      eq([(await pickerOf(page)).ids.length, (await stored(page, 'xod-themes')).list.length], [THEME_IDS.length + 11, 11], 'one deleted: eleven are kept');
      await page.click('#xod-th-import');
      await importCode(page, ownCode());
      eq([(await pickerOf(page)).ids.slice(-1), (await stored(page, 'xod-themes')).list.length], [['mine'], 12], 'there is room again');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('themes: my themes — when the browser has no room to keep them nothing changes, the person is told, and it works again once there is room', async () => {
    const { ctx, page, errors } = await openHome(browser, { query: '?theme=light' });
    try {
      const fillUp = () => page.evaluate(() => {
        const fill = (n) => { for (let i = 0; i < 40; i++) { try { localStorage.setItem(`pad-${n}-${i}`, 'x'.repeat(n)); } catch (e) { return; } } };
        for (const n of [1e6, 1e5, 1e4, 1e3, 100, 10, 1]) fill(n);
        try { localStorage.setItem('probe', 'x'.repeat(2000)); localStorage.removeItem('probe'); return false; } catch (e) { return true; }
      });
      const makeRoom = () => page.evaluate(() => { for (const k of Object.keys(localStorage)) if (k.startsWith('pad-')) localStorage.removeItem(k); });
      assert(await fillUp(), 'the test could not fill the storage');
      await page.click('#xod-gear');
      await page.click('#xod-th-import');
      await importCode(page, ownCode());
      eq(await codeSays(page), [LOCALES.en.storeFail, true], 'import: told that it could not be kept');
      eq(await page.evaluate(() => [window.__xod.custom().length, window.__xod.theme().id, document.getElementById('xod-studio').hidden, localStorage.getItem('xod-themes')]), [0, 'default', false, null], 'nothing changed; the panel is still there');
      await page.click('#xod-code-back');
      await page.click('#xod-th-custom');
      await page.fill('#xod-ed-name', 'Mine');
      await page.click('#xod-ed-save');
      await sleep(200);
      eq(await page.evaluate(() => [document.getElementById('xod-ed-msg').textContent, document.getElementById('xod-ed-save').disabled, window.__xod.custom().length, window.__xod.theme().id]), [LOCALES.en.storeFail, false, 0, 'default'], 'the editor says so, keeps the working copy and the button is on again');
      await makeRoom();
      await page.click('#xod-ed-save');
      await sleep(250);
      eq(await page.evaluate(() => [window.__xod.custom().map((t) => t.id), window.__xod.theme().id]), [['mine'], 'mine'], 'with room it works');
      // deleting needs a write too (it makes the data smaller, so a full storage cannot refuse it: the write is made to fail instead)
      await page.evaluate(() => {
        const set = Storage.prototype.setItem;
        window.__mend = () => { Storage.prototype.setItem = set; };
        Storage.prototype.setItem = function (k, v) { if (String(k).startsWith('xod-')) throw new DOMException('full', 'QuotaExceededError'); return set.call(this, k, v); };
      });
      await page.click('#xod-th-custom');
      await page.click('#xod-ed-delete');
      await page.click('#xod-ed-delete');
      await sleep(250);
      eq(await page.evaluate(() => [document.getElementById('xod-ed-msg').textContent, document.getElementById('xod-ed-delete').textContent, window.__xod.custom().length, window.__xod.theme().id, document.getElementById('xod-studio').hidden]), [LOCALES.en.storeFail, LOCALES.en.edDelete, 1, 'mine', false], 'a delete that could not be kept changes nothing, and the question is asked again');
      await page.evaluate(() => window.__mend());
      await page.click('#xod-ed-delete');
      await page.click('#xod-ed-delete');
      await sleep(250);
      eq(await page.evaluate(() => [window.__xod.custom().length, window.__xod.theme().id]), [0, 'default'], 'with room the delete works');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('themes: my themes — another tab follows: a theme made, changed or deleted here shows there at once; a theme chosen there that is gone here falls back to the default', async () => {
    const { ctx, page, errors } = await openHome(browser, { query: '?theme=light' });
    try {
      const other = await ctx.newPage();
      const errorsB = watchErrors(other);
      await attach(other, { query: '?theme=light' });
      const seen = (pg) => pg.evaluate(() => [window.__xod.custom().map((t) => t.id), window.__xod.theme().id, document.getElementById('xod-root').getAttribute('data-theme'), getComputedStyle(document.getElementById('xod-chip')).borderTopColor]);
      await page.bringToFront();
      await page.click('#xod-gear');
      await page.click('#xod-th-import');
      await importCode(page, ownCode());
      await sleep(300);
      eq((await seen(other)).slice(0, 3), [['mine'], 'mine', 'mine'], 'made here: it is there, and chosen');
      eq((await pickerOf(other)).ids.slice(-1), ['mine'], 'and in the picker of the other tab');
      // changed here (in place): the other tab paints the new colours
      await page.click('#xod-th-custom');
      await page.fill('#xod-c-accent', '#118833');
      await page.click('#xod-ed-save');
      await sleep(300);
      eq(await other.evaluate(() => getComputedStyle(document.getElementById('xod-switch')).backgroundColor), hexRgb('#118833'), 'changed here: the other tab paints the new colour');
      // chosen there: this tab follows
      await other.evaluate(() => window.__xod.set({ theme: 'neon' }));
      await sleep(300);
      eq(await page.evaluate(() => window.__xod.theme().id), 'neon', 'chosen in the other tab: this one follows');
      await other.evaluate(() => window.__xod.set({ theme: 'mine' }));
      await sleep(300);
      // the other tab has the editor open on it while it is deleted here
      await other.bringToFront();
      await other.click('#xod-gear');
      await other.click('#xod-th-custom');
      await other.fill('#xod-ed-name', 'Mine again');
      await page.bringToFront();
      await page.click('#xod-th-custom');
      await page.click('#xod-ed-delete');
      await page.click('#xod-ed-delete');
      await sleep(300);
      eq(await seen(other).then((s) => s.slice(0, 3)), [[], 'default', 'default'], 'deleted here: the other tab falls back to the default at once');
      eq(await other.evaluate(() => [window.__xod.studio().view, document.getElementById('xod-ed-name').value]), ['edit', 'Mine again'], 'its editor is still open with the working copy');
      await other.bringToFront();
      await other.click('#xod-ed-save');
      await sleep(300);
      eq(await seen(page).then((s) => s.slice(0, 2)), [['mine-again'], 'mine-again'], 'saved there: a theme that is gone is made again, and this tab sees it');
      noErrors(errors);
      noErrors(errorsB);
    } finally { await ctx.close(); }
  });

  await test('themes: my themes — a damaged or hostile stored list is cleaned when it is read, and a chosen theme of mine that arrives with slow storage is not lost', async () => {
    const hostile = [
      ['not JSON', 'not json'], ['not a list', '{"v":1,"list":"x"}'], ['rubbish in a list', '[null,5,"x",[],{}]'], ['very deep', '['.repeat(20000)], ['a number', '42'],
    ];
    for (const [label, raw] of hostile) {
      const { ctx, page, errors } = await openHome(browser, { settings: { theme: 'ghost' } });
      try {
        await page.evaluate((v) => localStorage.setItem('xod-themes', v), raw);
        await reloadReady(page);
        eq(await page.evaluate(() => [window.__xod.custom(), window.__xod.theme().id, document.getElementById('xod-root').getAttribute('data-theme')]), [[], 'default', 'default'], `${label}: the default theme and no themes of mine`);
        eq((await (async () => { await page.click('#xod-gear'); return pickerOf(page); })()).ids, THEME_IDS, `${label}: the picker shows the built-in themes only`);
        noErrors(errors);
      } finally { await ctx.close(); }
    }
    const { ctx, page, errors } = await openHome(browser, { settings: { theme: 'mine' } });
    try {
      const odd = JSON.parse('{"__proto__":{"polluted":1},"format":1,"id":"p","name":"P","mode":"light","light":{"bg":"#ffffff","fg":"#111111","muted":"#555555","border":"#cccccc","soft":"#eeeeee","accent":"#aa2255","accentFg":"#ffffff"}}');
      const mixed = [ownBase(), { ...ownBase(), id: 'evil', name: '<img src=x onerror=window.__pwned=1>' }, { ...ownBase(), id: 'calm', name: 'Not calm' }, { ...ownBase(), id: 'mine', name: 'Twice' }, odd];
      await page.evaluate((v) => localStorage.setItem('xod-themes', v), JSON.stringify({ v: 1, list: mixed }));
      await reloadReady(page);
      eq(await page.evaluate(() => [window.__xod.custom().map((t) => [t.id, t.name]), window.__xod.theme().id, window.__pwned === undefined, ({}).polluted === undefined, document.querySelectorAll('#xod-root img').length]),
        [[['mine', 'Mine'], ['p', 'P']], 'mine', true, true, 0], 'the good entries stay, the damaged, repeated and built-in ones go; the saved choice of one of mine is kept');
      await page.click('#xod-gear');
      eq((await pickerOf(page)), { ids: [...THEME_IDS, 'mine', 'p'], names: [...THEME_IDS.map((id) => LOCALES.en[`theme_${id}`]), 'Mine', 'P'], checked: ['mine'] }, 'the picker');
      noErrors(errors);
    } finally { await ctx.close(); }
    // the settings and the themes arrive together, late: the chosen theme of mine must not be taken for an unknown one
    const slow = await openHome(browser, { slowStorage: { ms: 1000, value: { enabled: true, lang: 'en', theme: 'mine' }, themes: { v: 1, list: [ownBase()] } }, query: '?theme=light' });
    try {
      await sleep(2200);
      eq(await slow.page.evaluate(() => [window.__xod.theme().id, document.getElementById('xod-root').getAttribute('data-theme'), [...document.querySelectorAll('.xod-swatch')].filter((b) => b.getAttribute('aria-checked') === 'true').map((b) => b.dataset.theme), getComputedStyle(document.getElementById('xod-switch')).backgroundColor]),
        ['mine', 'mine', ['mine'], hexRgb('#aa2255')], 'a chosen theme of mine arrives with the settings and is shown');
      noErrors(slow.errors);
    } finally { await slow.ctx.close(); }
  });

  await test('themes: my themes — a theme of mine paints the chip, the panel, the button and the sheet from its palette in X\'s light, dim and dark, and when it is deleted the default look comes back with nothing left behind', async () => {
    const duo = {
      ...ownBase(), id: 'duo', name: 'Duo', mode: 'auto', radius: 'sharp', shadow: 'hard',
      dark: { bg: '#101820', fg: '#f0f4f8', muted: '#b8c4d0', border: '#2c3a48', soft: '#18222c', accent: '#ffb347', accentFg: '#201400' },
      pattern: { type: 'stars', color: 'accent', opacity: 0.12, scale: 1 }, scene: { type: 'burst', color: 'accent', speed: 1 }, motion: { enter: 'pop' },
    };
    const checked = THEMES.validate(duo, { strict: true });
    assert(checked.ok, `the theme of the test is valid: ${checked.errors.join('; ')}`);
    const { ctx, page, errors } = await openHome(browser, { query: '?theme=light' });
    try {
      await gotoEnd(page);
      await untilPanel(page, true);
      await page.click('#xod-gate-settings');
      await page.click('#xod-th-import');
      await importCode(page, JSON.stringify(duo));
      await page.click('#xod-close');
      for (const x of ['light', 'dim', 'dark']) {
        await page.evaluate((mode) => { window.__mock.setTheme(mode); window.__xod.tick(); }, x);
        await sleep(80);
        const dark = x !== 'light';
        const want = THEMES.paletteOf(checked.theme, dark).colors;
        const vars = THEMES.resolve(checked.theme, dark).vars;
        const got = await page.evaluate(() => {
          const cs = (sel) => getComputedStyle(document.querySelector(sel));
          return {
            chip: [cs('#xod-chip').backgroundColor, cs('#xod-chip').color, cs('#xod-chip').borderTopColor],
            gate: [cs('#xod-gate').backgroundColor, cs('#xod-gate .xod-title').color, cs('#xod-gate .xod-hint').color],
            button: [cs('#xod-more').backgroundColor, cs('#xod-more').color],
            sheet: cs('#xod-sheet').backgroundColor,
            radii: [cs('#xod-chip').borderTopLeftRadius, cs('#xod-gate').borderTopLeftRadius, cs('#xod-more').borderTopLeftRadius],
            scheme: document.getElementById('xod-root').style.getPropertyValue('color-scheme'),
            deco: document.querySelectorAll('#xod-gate .xod-deco svg').length, confetti: document.querySelectorAll('#xod-gate .xod-scene-burst .xod-bp').length,
          };
        });
        const where = `my theme in a ${x} X`;
        eq(got.chip, [hexRgb(want.bg), hexRgb(want.fg), hexRgb(want.border)], `${where}: the chip`);
        eq(got.gate, [hexRgb(want.bg), hexRgb(want.fg), hexRgb(want.muted)], `${where}: the panel`);
        eq(got.button, [hexRgb(want.accent), hexRgb(want.accentFg)], `${where}: the button`);
        eq(got.sheet, hexRgb(want.bg), `${where}: the settings sheet`);
        eq(got.radii, [vars['--xod-r-chip'], vars['--xod-r-panel'], vars['--xod-r-btn']], `${where}: the corners`);
        eq([got.scheme, got.deco, got.confetti], [THEMES.resolve(checked.theme, dark).scheme, 1, 16], `${where}: colour scheme, pattern and scene`);
      }
      // deleted: the look of the extension itself, and nothing of the theme left on the page
      await page.click('#xod-gate-settings');
      await page.click('#xod-th-custom');
      await page.click('#xod-ed-delete');
      await page.click('#xod-ed-delete');
      await sleep(300);
      await page.click('#xod-close');
      eq(await page.evaluate(() => {
        const root = document.getElementById('xod-root');
        const left = [...root.style].filter((p) => p !== '--xod-left' && p !== '--xod-width');          // those two place the panel; they are not the theme's
        return [root.getAttribute('data-theme'), left, root.style.getPropertyValue('color-scheme'), document.querySelectorAll('#xod-gate .xod-deco, #xod-gate .xod-scene').length, window.__xod.custom().length];
      }), ['default', [], '', 0, 0], 'the default look is back, with no custom property, pattern or scene left');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('themes: my themes — nothing in a theme code can load, run or show anything: markup and links are text only, unknown fields are dropped, and no request leaves the page', async () => {
    const { ctx, page, errors } = await openHome(browser, { query: '?theme=light' });
    try {
      const requests = [];
      page.on('request', (r) => requests.push(r.url()));
      const hostile = {
        ...ownBase(), id: 'link', name: 'http://evil.example/t', author: 'https://evil.example/me', license: 'javascript:alert(1)',
        background: 'url(https://evil.example/b.png)', image: 'https://evil.example/i.png', onload: 'window.__pwned=1',
        pattern: { type: 'dots', href: 'https://evil.example/p.png', image: 'url(https://evil.example/pp.png)' },
        scene: { type: 'burst', script: 'window.__pwned=2' },
      };
      await page.click('#xod-gear');
      await page.click('#xod-th-import');
      await importCode(page, JSON.stringify(hostile));
      await sleep(600);
      const kept = JSON.stringify(await stored(page, 'xod-themes'));
      for (const w of ['evil.example/b', 'evil.example/i', 'evil.example/p', 'onload', '__pwned', 'href', '"background"', '"image"', '"script"', 'url(']) assert(!kept.includes(w), `${w} was kept: ${kept}`);
      eq(requests.filter((u) => /evil\.example/.test(u)), [], 'no request to the address in the code');
      eq(await page.evaluate(() => [window.__pwned === undefined, document.querySelectorAll('#xod-root img, #xod-root link, #xod-root script, #xod-root iframe, #xod-root object, #xod-root embed, #xod-root [src], #xod-root [href]').length,
        document.getElementById('xod-root').outerHTML.includes('evil.example/p'), document.getElementById('xod-root').style.cssText.includes('url(')]), [true, 0, false, false], 'nothing was created, run or loaded');
      eq((await pickerOf(page)).names.slice(-1), ['http://evil.example/t'], 'the address in a name is only text');
      // refused: markup and tricks with the direction of text in the visible fields
      for (const [field, value] of [['name', '<b>bold</b>'], ['author', '<script>alert(1)</script>'], ['license', 'MIT\u202e'], ['name', 'a\u0000b'], ['id', 'Bad Id!'], ['id', '../../x']]) {
        await page.click('#xod-th-import');
        await importCode(page, ownCode({ id: 'other', [field]: value }));
        const said = await codeSays(page);
        assert(said[0].startsWith(LOCALES.en.codeBad) && said[1], `${field} ${JSON.stringify(value)} must be refused: ${said[0]}`);
        await page.click('#xod-code-back');
      }
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('themes: my themes — the toolbar, the import and export panels and the editor fit a 320px phone in every language, left to right and right to left, with the buttons inside the sheet and the save bar at the bottom', async () => {
    const { ctx, page, errors } = await openHome(browser, { mobile: true, viewport: { width: 320, height: 568 }, settings: { theme: 'neon' } });
    try {
      const fit = () => page.evaluate(() => {
        const sheet = document.getElementById('xod-sheet');
        const sr = sheet.getBoundingClientRect();
        const bad = [];
        const clipped = (el) => el.scrollWidth > el.clientWidth + 1;
        for (const el of sheet.querySelectorAll('button, input, select, textarea, label, .xod-msg, .xod-read li, .xod-st-title, .xod-st-hint')) {
          if (el.getClientRects().length === 0) continue;                              // not on show
          const r = el.getBoundingClientRect();
          const name = el.id || el.className || el.tagName;
          if (r.left < sr.left - 1 || r.right > sr.right + 1) bad.push(`${name} sticks out`);
          if (el.matches('button, label, .xod-msg, .xod-read li, .xod-st-title, .xod-st-hint') && clipped(el)) bad.push(`${name} is clipped`);
        }
        if (sheet.scrollWidth > sheet.clientWidth + 1) bad.push('the sheet scrolls sideways');
        if (document.documentElement.scrollWidth > innerWidth) bad.push('the page scrolls sideways');
        if (sr.left < -1 || sr.right > innerWidth + 1) bad.push('the sheet leaves the screen');
        return bad;
      });
      const click = (id) => page.evaluate((i) => document.getElementById(i).click(), id);
      for (const code of Object.keys(LOCALES)) {
        await page.evaluate((c) => window.__xod.set({ lang: c }), code);
        await sleep(60);
        await page.evaluate(() => document.getElementById('xod-sheet').classList.add('xod-open'));
        eq(await fit(), [], `${code}: the settings with the toolbar`);
        await click('xod-th-import');
        await page.evaluate(() => { document.getElementById('xod-code').value = 'x'; document.getElementById('xod-code-add').click(); });
        eq(await fit(), [], `${code}: the import panel with a message`);
        await click('xod-code-back');
        await click('xod-th-export');
        eq(await fit(), [], `${code}: the export panel`);
        await click('xod-code-back');
        await click('xod-th-custom');
        await page.fill('#xod-c-bg', '#ff0000');                                       // the readability list and the message are on show
        const bar = await page.evaluate(() => {
          const sheet = document.getElementById('xod-sheet').getBoundingClientRect();
          const b = document.querySelector('.xod-st-bar').getBoundingClientRect();
          return { gap: sheet.bottom - b.bottom, lines: document.querySelectorAll('.xod-read li').length, scrolls: document.getElementById('xod-sheet').scrollHeight > document.getElementById('xod-sheet').clientHeight };
        });
        eq(await fit(), [], `${code}: the editor`);
        assert(bar.lines > 0 && bar.scrolls && bar.gap >= -2 && bar.gap <= 3, `${code}: the save bar is at the bottom of the sheet: ${JSON.stringify(bar)}`);
        await click('xod-ed-cancel');
        await page.evaluate(() => document.getElementById('xod-sheet').classList.remove('xod-open'));
      }
      // The preview stays in view on a tall screen, and scrolls away on a short one. The test reads how far the sheet really
      // scrolled: the editor is only a little taller than a 900 px screen, so there the sheet scrolls by less than the
      // preview's own distance from the top and the preview would sit near the top whether it is sticky or not. How much
      // it scrolls depends on the fonts of the machine (the same page scrolled 89 px with one font and 83 px with another).
      // So the tall screen is the shortest one that counts as tall, where the sheet scrolls a long way, and the test says
      // so if it did not scroll far enough to prove anything.
      const scrolled = (by) => page.evaluate((y) => {
        const sheet = document.getElementById('xod-sheet');
        sheet.scrollTop = y;
        return { at: sheet.scrollTop, top: document.getElementById('xod-prev-wrap').getBoundingClientRect().top - sheet.getBoundingClientRect().top };
      }, by);
      await page.evaluate(() => { window.__xod.set({ lang: 'en' }); document.getElementById('xod-sheet').classList.add('xod-open'); document.getElementById('xod-th-custom').click(); });
      const short = await scrolled(250);
      assert(short.at >= 200 && short.top < -50, `on a short screen the preview scrolls away with the fields: ${JSON.stringify(short)}`);
      await page.setViewportSize({ width: 412, height: 720 });                       // the style sheet counts 700 px and more as tall
      await sleep(200);
      const tall = await scrolled(150);
      assert(tall.at >= 140, `the sheet scrolled far enough to move a preview that is not sticky: ${JSON.stringify(tall)}`);
      assert(tall.top >= -1 && tall.top <= 12, `on a tall screen the preview stays at the top of the sheet: ${JSON.stringify(tall)}`);
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('themes: my themes, the editor — a field that gets the focus is never hidden behind the sticky preview or the save bar (Tab and Shift+Tab, a short phone and two tall ones)', async () => {
    for (const vp of [{ width: 320, height: 568 }, { width: 360, height: 720 }, { width: 412, height: 900 }]) {
      const { ctx, page, errors } = await openHome(browser, { mobile: true, viewport: vp, settings: { theme: 'neon' } });
      try {
        await page.click('#xod-gear');
        await page.click('#xod-th-custom');
        await page.fill('#xod-c-bg', '#ff0000');                                   // the list of what is hard to read and the message make the bar taller
        await sleep(150);
        const probe = () => page.evaluate(() => {
          const el = document.activeElement;
          if (!el || !el.closest('#xod-studio')) return { left: true };
          const sheet = document.getElementById('xod-sheet').getBoundingClientRect();
          const r = el.getBoundingClientRect();
          const wrap = document.getElementById('xod-prev-wrap');
          const sticky = getComputedStyle(wrap).position === 'sticky';
          const covers = [['the save bar', document.querySelector('.xod-st-bar')], ...(sticky ? [['the preview', wrap]] : [])];
          const inBar = !!el.closest('.xod-st-bar');
          const hidden = inBar ? [] : covers.filter(([, c]) => { const b = c.getBoundingClientRect(); return Math.min(r.bottom, b.bottom) - Math.max(r.top, b.top) > 1; }).map(([n]) => n);
          return { id: el.id || el.className || el.tagName, inBar, hidden, out: r.top < sheet.top - 1 || r.bottom > sheet.bottom + 1, sticky };
        });
        const walk = async (key, until) => {
          const seen = [];
          for (let i = 0; i < 70; i++) {
            await page.keyboard.press(key);
            await sleep(25);
            const p = await probe();
            if (p.left) break;
            seen.push(p);
            if (until(p)) break;
          }
          return seen;
        };
        await page.focus('#xod-ed-name');
        const fwd = await walk('Tab', (p) => p.id === 'xod-ed-cancel');
        const back = await walk('Shift+Tab', (p) => p.id === 'xod-ed-name');
        const where = `${vp.width}x${vp.height}`;
        assert(fwd.length >= 20 && back.length >= 20, `${where}: the walk visited ${fwd.length} / ${back.length} controls`);
        eq([fwd.filter((p) => p.hidden.length || p.out), back.filter((p) => p.hidden.length || p.out)], [[], []], `${where}: no control is hidden when it gets the focus`);
        eq(fwd[0].sticky, vp.height >= 700, `${where}: the preview is sticky only on a tall screen`);
        noErrors(errors);
      } finally { await ctx.close(); }
    }
  });

  /* ───────── themes: the gallery (the files in themes/, the checker, the pages and the Copy buttons) ───────── */

  const GALLERY = require(path.join(ROOT, 'tools', 'lib', 'themes-data.js'));
  const PAGES = require(path.join(ROOT, 'tools', 'lib', 'themes-pages.js'));

  await test('themes gallery: every file in themes/ follows the rules of the gallery and is a theme the extension takes as it is', async () => {
    const files = GALLERY.community();
    assert(files.length >= 5, `themes/ should hold the five starter themes, it holds ${files.length} file(s)`);
    for (const e of files) {
      eq(e.errors, [], `themes/${e.file}`);
      const r = THEMES.parseCode(e.text);
      assert(r.ok, `themes/${e.file}: the Import button refuses it (${r.reason}): ${r.errors.join('; ')}`);
      eq(r.warnings, [], `themes/${e.file}: warnings`);
      eq([e.id, e.file], [r.theme.id, `${r.theme.id}.json`], 'the file is named after the id');
    }
    eq([...new Set(files.map((e) => e.id))].length, files.length, 'every id once');
    for (const id of THEME_IDS) assert(!files.some((e) => e.id === id), `${id} is a built-in theme`);
  });

  await test('themes gallery: the checker refuses a wrong licence, no author, a wrong file name, a built-in or repeated id or name, a big file, a warning, a web address and odd files — and takes a good one', async () => {
    const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'themes', 'sunset.json'), 'utf8'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xod-themes-'));
    const mk = (over) => ({ ...base, ...over });
    const without = (key) => { const r = { ...base }; delete r[key]; return r; };
    // files: { 'name.json': object | text | null (a folder) } -> every problem, with the file it belongs to
    const problems = (files) => {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir);
      for (const [f, c] of Object.entries(files)) {
        if (c === null) fs.mkdirSync(path.join(dir, f));
        else fs.writeFileSync(path.join(dir, f), typeof c === 'string' ? c : `${JSON.stringify(c, null, 2)}\n`);
      }
      return GALLERY.community(dir).flatMap((e) => e.errors.map((m) => `${e.file}: ${m}`));
    };
    const refused = (files, re, what) => { const list = problems(files); assert(list.some((m) => re.test(m)), `${what}: expected ${re}, got ${list.join(' | ') || 'nothing'}`); };
    try {
      eq(problems({ 'sunset.json': base }), [], 'a good file');
      eq(problems({ 'sunset.json': `﻿${JSON.stringify(base)}` }), [], 'a file that starts with a byte order mark (some Windows editors add one)');
      eq(problems({ 'sunset.json': base, 'README.md': '# Themes', '.DS_Store': 'x', '.gitkeep': '' }), [], 'README.md and the files that start with a dot are left alone');
      eq(problems({}), [], 'an empty folder');
      eq(GALLERY.community(path.join(dir, 'not-there')), [], 'no folder at all');

      refused({ 'sunset.json': mk({ license: 'GPL-3.0' }) }, /"license" must be one of: MIT, CC0-1\.0/, 'another licence');
      refused({ 'sunset.json': mk({ license: 'mit' }) }, /"license" must be one of/, 'the licence in lower case');
      refused({ 'sunset.json': without('license') }, /"license" must be one of/, 'no licence');
      refused({ 'sunset.json': without('author') }, /"author" is required/, 'no author');
      refused({ 'sunset.json': mk({ author: '' }) }, /^sunset\.json: author/, 'an empty author');
      refused({ 'other.json': base }, /must be named after the theme's id: sunset\.json/, 'a file named differently from its id');
      refused({ 'Sunset.json': base }, /must be named after the theme's id: sunset\.json/, 'the case of the file name counts');
      refused({ 'calm.json': mk({ id: 'calm', name: 'Quiet' }) }, /the id "calm" belongs to a built-in theme/, 'a built-in id');
      refused({ 'quiet.json': mk({ id: 'quiet', name: 'Calm' }) }, /is the name of the built-in theme calm/, 'a built-in name');
      refused({ 'quiet.json': mk({ id: 'quiet', name: '  CALM ' }) }, /is the name of the built-in theme calm/, 'a built-in name in other letters');
      refused({ 'one.json': mk({ id: 'one', name: 'Same' }), 'two.json': mk({ id: 'two', name: 'same' }) }, /^two\.json: the name "same" is already used by one\.json/, 'one name for two themes');
      refused({ 'copy.json': base, 'sunset.json': base }, /^sunset\.json: the id "sunset" is already used by copy\.json/, 'one id for two files');
      refused({ 'sunset.json': ' '.repeat(GALLERY.MAX_FILE) + JSON.stringify(base) }, /takes at most 16000/, 'a file that is too big for Import');
      refused({ 'sunset.json': '{ not json' }, /not valid JSON/, 'a file that is not JSON');
      refused({ 'sunset.json': '' }, /not valid JSON/, 'an empty file');
      refused({ 'sunset.json': mk({ light: { ...base.light, muted: '#767676' } }) }, /could be easier to read.*no warnings/, 'a warning counts as an error');
      refused({ 'sunset.json': mk({ light: { ...base.light, muted: '#8a8a8a' } }) }, /hard to read/, 'a colour that is hard to read');
      refused({ 'sunset.json': mk({ css: 'body{display:none}' }) }, /css: unknown field/, 'a field that is not in the format');
      refused({ 'sunset.json': mk({ name: 'See http://example.com' }) }, /not web addresses/, 'a web address in the name');
      refused({ 'sunset.json': mk({ author: 'www.example.com' }) }, /not web addresses/, 'a web address as the author');
      refused({ 'sunset.json': mk({ name: { en: 'Sunset', ar: 'https://example.com' } }) }, /not web addresses/, 'a web address in the name in another language');
      refused({ 'notes.txt': 'hello' }, /only \.json theme files/, 'a file that is not a theme');
      refused({ 'sunset.json.bak': 'x' }, /only \.json theme files/, 'a backup copy');
      refused({ 'folder': null }, /folders do not belong/, 'a folder');
      // every refusal is a message about its own file: a good file next to a bad one stays good
      const mixed = problems({ 'sunset.json': base, 'bad.json': mk({ id: 'bad', name: 'Bad one', license: 'GPL-3.0' }) });
      assert(mixed.length === 1 && mixed[0].startsWith('bad.json:'), `a good file next to a bad one: ${mixed.join(' | ')}`);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await test('themes gallery: npm run check:themes fails on a bad file and passes on a good folder (the check that the CI runs on a pull request)', async () => {
    const { spawnSync } = require('child_process');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xod-themes-cli-'));
    const cli = path.join(ROOT, 'tools', 'check-themes.js');
    const run = (...args) => spawnSync(process.execPath, [cli, ...args], { env: { ...process.env, XOD_THEMES_DIR: dir }, encoding: 'utf8' });
    try {
      let r = run();
      eq([r.status, /themes OK \(0 theme files in themes\/, 7 built in\)/.test(r.stdout)], [0, true], `an empty folder: ${r.stdout}${r.stderr}`);
      const good = fs.readFileSync(path.join(ROOT, 'themes', 'sunset.json'), 'utf8');
      fs.writeFileSync(path.join(dir, 'sunset.json'), good);
      r = run();
      eq([r.status, /themes OK \(1 theme file in themes\//.test(r.stdout)], [0, true], `a good file: ${r.stdout}${r.stderr}`);
      fs.writeFileSync(path.join(dir, 'sunset.json'), good.replace('"MIT"', '"GPL-3.0"'));
      r = run();
      eq(r.status, 1, 'a wrong licence fails the check');
      assert(/1 problem\(s\) in themes\/:\n - themes\/sunset\.json: "license" must be one of: MIT, CC0-1\.0/.test(r.stderr), `the message names the file and the rule: ${r.stderr}`);
      eq(run('--write').status, 1, 'the pages are made only from the real themes/ folder, not from a made-up one');
      const real = spawnSync(process.execPath, [cli], { encoding: 'utf8' });
      eq(real.status, 0, `the real themes/ folder passes: ${real.stdout}${real.stderr}`);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await test('themes gallery: the pages are made from the themes — repeatable, put once before the FAQ with nothing else touched, and every text escaped for the place it goes to', async () => {
    const opts = { sizeOf: () => ({ width: 1144, height: 576 }) };
    const entries = [...GALLERY.builtins(), ...GALLERY.community()];
    const doc = '<!doctype html>\n<html><head>\n<script src="docs/site/demo.js" defer></script>\n</head><body>\n<section class="section" id="how">how</section>\n\n<section class="section" id="faq" aria-labelledby="faq-h">faq</section>\n</body></html>\n';
    const once = PAGES.page(doc, 'en', entries, opts);
    eq(PAGES.page(once, 'en', entries, opts), once, 'making the page again changes nothing');
    assert(once.indexOf('id="how"') < once.indexOf('id="themes"') && once.indexOf('id="themes"') < once.indexOf('id="faq"'), 'the gallery goes between the other sections and the FAQ');
    eq([once.split('docs/site/themes.js').length - 1, once.split('<!-- themes:start').length - 1, once.split('<!-- themes:end -->').length - 1], [1, 1, 1], 'one script, one block');
    eq(once.replace(/<!-- themes:start[\s\S]*<!-- themes:end -->\n\n/, '').replace('<script src="docs/site/themes.js" defer></script>\n', ''), doc, 'everything else is exactly as it was');
    // a changed theme changes the block and only the block
    const one = entries.filter((e) => e.kind === 'builtin').slice(0, 2);
    const smaller = PAGES.page(once, 'en', one, opts);
    assert(!smaller.includes('id="theme-sunset"') && smaller.includes('id="theme-default"') && smaller.split('docs/site/themes.js').length === 2, 'the block follows the themes, the script is not added twice');
    eq(smaller.slice(0, once.indexOf('<!-- themes:start')), once.slice(0, once.indexOf('<!-- themes:start')), 'the part before the block is untouched');
    // the Arabic page reaches everything one folder up and shows Arabic names, for the built-in themes too
    const ar = PAGES.page(doc.replace('docs/site/demo.js', '../docs/site/demo.js'), 'ar', entries, opts);
    for (const part of ['src="../docs/site/themes.js"', 'src="../docs/themes/sunset-light.png"', 'srcset="../docs/themes/sunset-dark.png"', 'href="../themes/sunset.json"', '<h4><bdi>الافتراضي</bdi></h4>', '<h4><bdi>غروب</bdi></h4>']) assert(ar.includes(part), `the Arabic page: ${part}`);
    assert(!/src="docs\//.test(ar) && !/href="themes\//.test(ar), 'the Arabic page has no path that starts in its own folder');
    assert(once.includes('dir=') === false && once.includes('<h4><bdi>Default</bdi></h4>') && once.includes('<h4><bdi>Sunset</bdi></h4>'), 'the English page keeps the English names');
    // a theme with one look has one picture, one with two looks has the dark one for a dark page
    assert(/<picture>\s*<img src="docs\/themes\/midnight\.png"/.test(once) && /<source media="\(prefers-color-scheme: dark\)" srcset="docs\/themes\/sunset-dark\.png">/.test(once), 'pictures: one look, or both');
    // only the themes that can be imported have Copy and Download; the code in the page is the file
    for (const e of entries) {
      const card = new RegExp(`<li class="theme" id="theme-${e.id}">[\\s\\S]*?</li>`).exec(once)[0];
      eq([/data-copy-theme/.test(card), /download>/.test(card), /<script type="application\/json"/.test(card)], e.kind === 'community' ? [true, true, true] : [false, false, false], `${e.id}: the buttons`);
      if (e.kind === 'community') eq(JSON.parse(new RegExp(`id="code-${e.id}">([\\s\\S]*?)</script>`).exec(card)[1]), JSON.parse(e.text), `${e.id}: the code in the page is the file`);
    }
    // text that came from a theme, whatever the checker let through, is escaped where it goes
    const evil = { kind: 'community', id: 'evil', file: 'evil.json', text: '{"id":"evil"}', errors: [], theme: { ...THEMES.get('calm'), id: 'evil', name: { en: '</h4><img src=x onerror=alert(1)>&"\'' }, author: '"><script>alert(1)</script>', license: 'MIT' } };
    const evilHtml = PAGES.section([evil], 'en', opts).replace(/<script type="application\/json"[\s\S]*?<\/script>/g, '');
    assert(!/<img src=x|<script>alert|<\/h4><img/.test(evilHtml), `hostile text stayed text: ${evilHtml.match(/.*evil.*/g)}`);
    assert(evilHtml.includes('&lt;/h4&gt;&lt;img src=x onerror=alert(1)&gt;&amp;&quot;&#39;') && evilHtml.includes('&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;'), 'the hostile name and author are shown as plain text');
    let thrown = '';
    try { PAGES.card({ ...evil, text: '{"name":"</script><script>alert(1)"}' }, 'en', opts); } catch (e) { thrown = e.message; }
    assert(/"<"/.test(thrown), `a code with a "<" cannot be put into a page: ${thrown}`);
    const evilMd = PAGES.readme([{ ...evil, theme: { ...evil.theme, name: { en: '[click](javascript:alert(1)) ![x](y)\n# <b>' }, author: '*me* [x]' } }], opts);
    const evilText = evilMd.replace(/<picture>[\s\S]*?<\/picture>/g, '');       // inside the picture it is an HTML attribute (escaped as such), not Markdown
    assert(!/(^|[^\\])\[click\]\(/.test(evilText) && !/(^|[^\\])!\[x\]\(/.test(evilText) && !/<b>/.test(evilText), `hostile text stayed text in the Markdown: ${evilText.match(/### .*/g)}`);
    eq(evilMd.split('\n').filter((l) => /^### /.test(l)).length, 1, 'a line break in a name does not start a second heading');
  });

  await test('themes gallery: the pages of the website and themes/README.md carry the gallery — a card for every built-in theme, a code in the page for every Copy button, and pictures that exist', async () => {
    for (const [file, lang] of [['index.html', 'en'], ['ar/index.html', 'ar']]) {
      const html = fs.readFileSync(path.join(ROOT, file), 'utf8');
      const up = lang === 'ar' ? '../' : '';
      eq([html.split('<!-- themes:start').length - 1, html.split('<!-- themes:end -->').length - 1], [1, 1], `${file}: one generated block`);
      assert(html.includes(`<script src="${up}docs/site/themes.js" defer></script>`), `${file}: loads themes.js`);
      const ids = [...html.matchAll(/<li class="theme" id="theme-([a-z0-9-]+)">/g)].map((m) => m[1]);
      for (const id of THEME_IDS) assert(ids.includes(id), `${file}: no card for the built-in theme ${id}`);
      eq([...new Set(ids)].length, ids.length, `${file}: a card twice`);
      for (const m of html.matchAll(/data-copy-theme="([^"]+)"/g)) {
        const block = new RegExp(`<script type="application/json" id="${m[1]}">([\\s\\S]*?)</script>`).exec(html);
        assert(block, `${file}: ${m[1]} has no code in the page`);
        const r = THEMES.parseCode(block[1]);
        assert(r.ok, `${file}: the code of ${m[1]} is refused by Import (${r.reason})`);
      }
      for (const m of html.matchAll(/(?:src|srcset)="((?:\.\.\/)?docs\/themes\/[^"]+)"/g)) assert(fs.existsSync(path.join(ROOT, lang === 'ar' ? 'ar' : '.', m[1])), `${file}: the picture ${m[1]} does not exist`);
    }
    const readme = fs.readFileSync(path.join(ROOT, 'themes', 'README.md'), 'utf8');
    for (const m of readme.matchAll(/(?:src|srcset)="(\.\.\/docs\/themes\/[^"]+)"/g)) assert(fs.existsSync(path.join(ROOT, 'themes', m[1])), `themes/README.md: the picture ${m[1]} does not exist`);
    for (const id of THEME_IDS) assert(readme.includes(`../docs/themes/${id}`), `themes/README.md: no picture of the built-in theme ${id}`);
  });

  await test('themes gallery: "Copy code" on the website puts the theme\'s text on the clipboard (with or without the clipboard API) and says so; without JavaScript only the download link is there', async () => {
    const http = require('http');
    const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };
    const server = http.createServer((req, res) => {
      const f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]).replace(/\/$/, '/index.html'));
      if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream' });
      fs.createReadStream(f).pipe(res);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const files = GALLERY.community();
    const fileText = (f) => fs.readFileSync(path.join(ROOT, 'themes', f), 'utf8');
    try {
      for (const [url, lang] of [['/index.html', 'en'], ['/ar/index.html', 'ar']]) {
        const W = PAGES.TEXT[lang];
        const ctx = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'], viewport: { width: 1280, height: 900 } });
        const page = await ctx.newPage();
        const errors = [];
        page.on('pageerror', (e) => errors.push(e.message));
        page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
        try {
          await page.goto(base + url);
          const buttons = page.locator('#themes [data-copy-theme]');
          eq(await buttons.count(), files.length, `${lang}: a Copy button for every shared theme`);
          eq(await page.locator('#themes .theme').count(), THEME_IDS.length + files.length, `${lang}: a card for every theme`);
          for (let i = 0; i < files.length; i++) assert(await buttons.nth(i).isVisible(), `${lang}: Copy button ${i} is shown when JavaScript runs`);
          for (const e of files) {
            const button = page.locator(`[data-copy-theme="code-${e.id}"]`);
            eq((await button.textContent()).trim(), W.copy, `${lang}: ${e.id}: the label before`);
            await button.click();
            eq(await page.evaluate(() => navigator.clipboard.readText()), fileText(e.file).replace(/\n$/, ''), `${lang}: ${e.id}: the clipboard holds the file`);
            eq((await button.textContent()).trim(), W.copied, `${lang}: ${e.id}: the button says it is copied`);
          }
          if (lang === 'en') {
            await sleep(2500);
            eq((await page.locator('[data-copy-theme="code-sunset"]').textContent()).trim(), W.copy, 'the label comes back');
          }
          await sleep(150);       // the live region is emptied and filled again a moment after the click
          assert((await page.locator('[data-themes-status]').textContent()).includes(`: ${W.copied}`), `${lang}: a screen reader is told`);
          noErrors(errors);
        } finally { await ctx.close(); }
      }
      // an old browser, or a page that is not on https: no clipboard API, the copy comes from a hidden box
      const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      await ctx2.addInitScript(() => {
        Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
        document.addEventListener('copy', () => { const a = document.activeElement; window.__copied = a && typeof a.value === 'string' ? a.value.slice(a.selectionStart, a.selectionEnd) : ''; });
      });
      const p2 = await ctx2.newPage();
      try {
        await p2.goto(`${base}/index.html`);
        const button = p2.locator('[data-copy-theme="code-ocean"]');
        await button.scrollIntoViewIfNeeded();
        await button.click();
        await sleep(150);
        eq(await p2.evaluate(() => window.__copied), fileText('ocean.json').replace(/\n$/, ''), 'without the clipboard API the text is copied from a hidden box');
        eq((await button.textContent()).trim(), PAGES.TEXT.en.copied, 'and the button says so');
        eq(await p2.evaluate(() => document.querySelectorAll('textarea').length), 0, 'the hidden box is gone again');
      } finally { await ctx2.close(); }
      // without JavaScript there is nothing to press: the download links are the way
      for (const url of ['/index.html', '/ar/index.html']) {
        const ctx3 = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 1280, height: 900 } });
        const p3 = await ctx3.newPage();
        try {
          await p3.goto(base + url);
          const copy = p3.locator('#themes [data-copy-theme]');
          for (let i = 0; i < await copy.count(); i++) assert(!(await copy.nth(i).isVisible()), `${url}: Copy button ${i} must stay hidden without JavaScript`);
          const links = p3.locator('#themes a[download]');
          eq(await links.count(), files.length, `${url}: a download link for every shared theme`);
          const href = await links.first().getAttribute('href');
          const res = await fetch(new URL(href, base + url));
          eq([res.status, (await res.text()) === fileText(path.basename(href))], [200, true], `${url}: the link gives the file`);
        } finally { await ctx3.close(); }
      }
    } finally { server.close(); }
  });

  await test('themes gallery: every shared theme imports in the extension exactly as it is — chosen at once, with its own colours', async () => {
    const { ctx, page, errors } = await openHome(browser, { query: '?theme=light' });
    try {
      await page.click('#xod-gear');
      for (const e of GALLERY.community()) {
        await page.click('#xod-th-import');
        await importCode(page, e.text);
        const palette = e.theme.mode === 'dark' ? e.theme.dark : e.theme.light;       // X is in its light mode on this page
        eq(await page.evaluate(() => [window.__xod.theme().id, getComputedStyle(document.getElementById('xod-switch')).backgroundColor]), [e.id, hexRgb(palette.accent)], `${e.file}: chosen and painted`);
        eq(await page.textContent('#xod-th-msg'), LOCALES.en.codeAdded, `${e.file}: the person is told`);
      }
      const p = await pickerOf(page);
      eq(p.ids, [...THEME_IDS, ...GALLERY.community().map((e) => e.id)], 'all of them, after the built-in ones');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  /* ───────── layout and real input ───────── */

  await test('wheel (desktop): scrolling to the end shows the panel, last post readable above it, scrolling back is never blocked', async () => {
    const { ctx, page, server, errors } = await openHome(browser);
    try {
      await wheelDownUntilStuck(page);
      assert(await panelVisible(page), 'panel not shown');
      eq(cursorReqs(server).length, 0, 'requests');
      const geo = await page.evaluate(() => {
        const gate = document.getElementById('xod-gate').getBoundingClientRect();
        const arts = [...document.querySelectorAll('article[data-pid]')];
        const last = arts.map((a) => a.getBoundingClientRect()).sort((p, q) => q.bottom - p.bottom)[0];
        return { gateTop: gate.top, lastBottom: last.bottom, y: window.__pos() };
      });
      assert(geo.lastBottom <= geo.gateTop + 1, `the last post is hidden behind the panel (${geo.lastBottom} > ${geo.gateTop})`);
      await page.mouse.wheel(0, -1500);
      await sleep(400);
      assert((await page.evaluate(() => window.__pos())) < geo.y - 1000, 'scrolling up is blocked');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('panel look: the button is centred in the panel, white bold text, with room above it (the generic control reset must not win)', async () => {
    const { ctx, page } = await openHome(browser);
    try {
      await gotoEnd(page);
      await untilPanel(page, true);
      const g = await page.evaluate(() => {
        const btn = document.getElementById('xod-more');
        const gate = document.getElementById('xod-gate').getBoundingClientRect();
        const b = btn.getBoundingClientRect();
        const cs = getComputedStyle(btn);
        const link = getComputedStyle(document.getElementById('xod-gate-settings'));
        return {
          color: cs.color, weight: Number(cs.fontWeight), size: cs.fontSize, marginTop: cs.marginTop,
          offCenter: Math.abs((b.left + b.right) / 2 - (gate.left + gate.right) / 2),
          linkSize: link.fontSize, linkMarginTop: link.marginTop,
        };
      });
      eq(g.color, 'rgb(255, 255, 255)', 'button text colour');
      assert(g.weight >= 700, `button text is not bold (${g.weight})`);
      eq(g.size, '15px', 'button font size');
      eq(g.marginTop, '12px', 'space above the button');
      assert(g.offCenter <= 1.5, `button is ${g.offCenter}px off the centre of the panel`);
      eq(g.linkSize, '12.5px', 'size of the settings link');
      eq(g.linkMarginTop, '8px', 'space above the settings link');
    } finally { await ctx.close(); }
  });

  await test('touch (mobile): swiping to the end shows the panel clear of X\'s bottom bar; the button works with a tap', async () => {
    const { ctx, page, server, errors } = await openHome(browser, { mobile: true });
    try {
      const cdp = await ctx.newCDPSession(page);
      await swipeUntilStuck(cdp, page);
      assert(await panelVisible(page), 'panel not shown');
      const geo = await page.evaluate(() => {
        const nav = document.querySelector('.bottom-nav').getBoundingClientRect();
        const gate = document.getElementById('xod-gate').getBoundingClientRect();
        return { navTop: nav.top, gateBottom: gate.bottom, gateLeft: gate.left, gateRight: gate.right, vw: innerWidth };
      });
      assert(geo.gateBottom <= geo.navTop, `panel overlaps the nav bar (${geo.gateBottom} > ${geo.navTop})`);
      assert(geo.gateLeft >= 0 && geo.gateRight <= geo.vw, 'panel is wider than the screen');
      eq(cursorReqs(server).length, 0, 'requests while waiting');
      await page.tap('#xod-more');
      await until(page, () => window.__mock.info().items >= 40);
      eq(cursorReqs(server).length, 1, 'requests after the tap');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('mobile: the status chip stays clear of the bottom bar and sits at the left of the feed', async () => {
    const { ctx, page } = await openHome(browser, { mobile: true });
    try {
      const geo = await page.evaluate(() => {
        const nav = document.querySelector('.bottom-nav').getBoundingClientRect();
        const chip = document.getElementById('xod-chip').getBoundingClientRect();
        return { navTop: nav.top, chipBottom: chip.bottom, chipLeft: chip.left };
      });
      assert(geo.chipBottom <= geo.navTop, `chip overlaps the nav bar (${geo.chipBottom} > ${geo.navTop})`);
      assert(geo.chipLeft >= 0 && geo.chipLeft < 40, `chip is not at the left edge (${geo.chipLeft})`);
    } finally { await ctx.close(); }
  });

  await test('desktop: the chip sits on the feed column and never covers X\'s sidebar account button', async () => {
    const { ctx, page } = await openHome(browser);
    try {
      const geo = await page.evaluate(() => {
        const main = document.querySelector('main').getBoundingClientRect();
        const chip = document.getElementById('xod-chip').getBoundingClientRect();
        const acc = document.querySelector('.account').getBoundingClientRect();
        const overlap = !(chip.right < acc.left || chip.left > acc.right || chip.bottom < acc.top || chip.top > acc.bottom);
        return { mainLeft: main.left, mainRight: main.right, chipLeft: chip.left, chipRight: chip.right, overlap };
      });
      assert(geo.chipLeft >= geo.mainLeft && geo.chipRight <= geo.mainRight, 'chip is outside the feed column');
      assert(!geo.overlap, 'chip covers the sidebar account button');
    } finally { await ctx.close(); }
  });

  await test('Arabic interface (RTL layout): chip and panel stay on the feed column', async () => {
    const { ctx, page, errors } = await openHome(browser, { query: '?rtl=1' });
    try {
      await gotoEnd(page);
      assert(await panelVisible(page), 'panel not shown');
      const geo = await page.evaluate(() => {
        const m = document.querySelector('main').getBoundingClientRect();
        const c = document.getElementById('xod-chip').getBoundingClientRect();
        const g = document.getElementById('xod-gate').getBoundingClientRect();
        return { ml: m.left, mr: m.right, cl: c.left, cr: c.right, gl: g.left, gr: g.right };
      });
      assert(geo.cl >= geo.ml && geo.cr <= geo.mr, `chip outside the feed column: ${JSON.stringify(geo)}`);
      assert(geo.gl >= geo.ml - 1 && geo.gr <= geo.mr + 1, `panel outside the feed column: ${JSON.stringify(geo)}`);
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('leaving /home hides the extension\'s UI but keeps the parked page; coming back shows the panel again', async () => {
    const { ctx, page, server, errors } = await openHome(browser);
    try {
      await gotoEnd(page);
      assert(await panelVisible(page), 'panel before leaving');
      await page.evaluate(() => window.__mock.navigate('/someone/status/777'));
      await sleep(1000);
      eq(await page.evaluate(() => getComputedStyle(document.getElementById('xod-root')).display), 'none', 'UI on another page');
      eq((await st(page)).held.length, 1, 'still parked');
      eq(cursorReqs(server).length, 0, 'requests while away');
      await page.evaluate(() => window.__mock.navigate('/home'));
      await sleep(1000);
      assert(await panelVisible(page), 'panel after coming back');
      await page.click('#xod-more');
      await until(page, () => window.__mock.info().items >= 40);
      eq(cursorReqs(server).length, 1, 'requests');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('a visible dialog (compose, image viewer) hides the extension\'s UI; a hidden one does not', async () => {
    const { ctx, page, errors } = await openHome(browser);
    try {
      await gotoEnd(page);
      assert(await panelVisible(page), 'panel before');
      await page.evaluate(() => {
        const d = document.createElement('div');
        d.id = 'ghost';
        d.setAttribute('aria-modal', 'true');
        d.style.display = 'none';
        document.body.appendChild(d);
      });
      await sleep(900);
      assert(await panelVisible(page), 'a hidden aria-modal element must not hide the panel');
      await page.evaluate(() => document.getElementById('ghost').remove());
      await page.evaluate(() => { window.__dlg = window.__mock.openModal(); });
      await sleep(900);
      eq(await page.evaluate(() => getComputedStyle(document.getElementById('xod-root')).display), 'none', 'UI while a dialog is open');
      await page.evaluate(() => window.__dlg.remove());
      await sleep(900);
      assert(await panelVisible(page), 'panel after the dialog closed');
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('the panel waits for the real end of the posts: not shown while a screen or more of posts is still below it', async () => {
    const { ctx, page, server, errors } = await openHome(browser);
    try {
      // close enough for X to ask for the next page (it does so two screens before the end), but far from the end
      await page.evaluate(() => { scrollTo(0, window.__mock.info().total - 2.7 * innerHeight); });
      await until(page, () => window.__xod.state().held.length === 1);
      await sleep(500);
      assert(!(await panelVisible(page)), 'the panel is up while about two screens of posts are still below');
      eq(cursorReqs(server).length, 0, 'requests');
      await gotoEnd(page);
      await untilPanel(page, true);
      assert(await lastPostClearOfPanel(page), 'the last post is covered by the panel');
      // scrolling back up (more than the hide distance) takes the panel away again
      await page.evaluate(() => { scrollTo(0, window.scrollY - 1200); });
      await untilPanel(page, false);
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  await test('while waiting, the room below the posts follows the end of the posts when they grow with no scrolling at all (an image finishes loading)', async () => {
    const { ctx, page, errors } = await openHome(browser);
    try {
      await gotoEnd(page);
      await untilPanel(page, true);
      await sleep(400);
      const read = () => page.evaluate(() => {
        const sp = document.getElementById('xod-spacer');
        const l = document.getElementById('list');
        return { top: parseFloat(sp.style.top), end: l.getBoundingClientRect().bottom + window.scrollY };
      });
      const before = await read();
      assert(Math.abs(before.top - before.end) <= 2, `the room is ${Math.abs(before.top - before.end)}px away from the end before the growth`);
      await page.evaluate(() => window.__mock.lateGrow(120));
      await sleep(400);                                          // no scroll, no request, nothing else happens
      const after = await read();
      assert(after.end - before.end >= 100, `the mock did not grow (${before.end} -> ${after.end})`);
      assert(Math.abs(after.top - after.end) <= 2, `the room did not follow the end: room ${after.top}, end ${after.end}`);
      noErrors(errors);
    } finally { await ctx.close(); }
  });

  const variants = [
    ['an inner element scrolls instead of the window', '?scroller=inner', (s) => assert(s.scrollerIsInner, 'inner scroller was not detected')],
    ['markup without data-testid="cellInnerDiv"', '?nocell=1'],
    ['no virtualisation (normal document flow)', '?mode=flow'],
    ['X unmounts aggressively (no buffer)', '?buf=0'],
    ['posts grow after mounting (images loading)', '?jitter=1'],
    ['the app root has the height of the window and the posts overflow it (like X\'s markup)', '?rootfixed=1', (s, page) => page.evaluate(() => {
      const root = document.getElementById('react-root').getBoundingClientRect();
      if (root.height > innerHeight + 2) throw new Error('the variant is not what it should be: the root grew with its content');
    })],
  ];
  for (const [name, query, extra] of variants) {
    await test(`variant: ${name}`, async () => {
      const { ctx, page, server, errors } = await openHome(browser, { query });
      try {
        await gotoEnd(page);
        const s = await st(page);
        eq(s.held.length, 1, 'parked');
        assert(await panelVisible(page), 'panel not shown');
        eq(cursorReqs(server).length, 0, 'requests while waiting');
        if (extra) await extra(s, page);
        if (!/scroller=inner/.test(query)) {
          await gotoEnd(page, { wait: 400 });                   // the reader keeps scrolling (posts may have grown meanwhile)
          assert(await lastPostClearOfPanel(page), 'the last post is covered by the panel');
        }
        await page.click('#xod-more');
        await until(page, () => window.__mock.info().items >= 40);
        eq(cursorReqs(server).length, 1, 'requests after the press');
        noErrors(errors);
      } finally { await ctx.close(); }
    });
  }

  await browser.close();

  /* ───────── the packaged extension, loaded into real Chromium, on a page with a strict CSP ───────── */

  // like X: scripts only with the page's own nonce or from X's CDN; nothing from chrome-extension://
  // (styles too: the interface's own style sheet comes from the manifest, and a theme is painted through the style object only)
  const STRICT_CSP = "script-src 'nonce-xodTest' https://abs.twimg.com; style-src 'nonce-xodTest'; object-src 'none'; base-uri 'self'";

  // reads the diagnostics text from the settings sheet of a packaged build (it has no test hooks)
  async function packagedDiag(page) {
    // while the "batch finished" panel is up the chip is hidden and the panel has its own settings link
    const viaPanel = await page.evaluate(() => document.getElementById('xod-gate').classList.contains('xod-on'));
    await page.click(viaPanel ? '#xod-gate-settings' : '#xod-gear');
    await page.evaluate(() => { document.getElementById('xod-diag-box').open = true; });
    await page.waitForFunction(() => /hook: ready/.test(document.getElementById('xod-diag').textContent), null, { timeout: 5000 });
    await sleep(300);
    const text = await page.textContent('#xod-diag');
    await page.click('#xod-close');
    return text;
  }

  // full = also checks the settings (shared with other tabs, saved for new tabs)
  async function packagedRun(extDir, { full, via, injected }) {
    assert(fs.existsSync(path.join(extDir, 'manifest.json')), `${extDir}: run \`node tools/build.js\` first`);
    for (const f of ['hook.js', 'content.js', 'i18n.js', 'themes.js', 'scenes.js', 'content.css']) assert(fs.existsSync(path.join(extDir, f)), `${f} is not in the package`);
    assert(!fs.readFileSync(path.join(extDir, 'content.js'), 'utf8').includes('__XOD_TEST__'), 'test hooks were not stripped from the shipped build');
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'xod-profile-'));
    const ctx = await chromium.launchPersistentContext(userData, {
      executablePath: CHROME,
      headless: true,
      viewport: { width: 1280, height: 900 },
      locale: 'en-US',
      ignoreDefaultArgs: ['--disable-extensions'],
      args: ['--no-sandbox', '--disable-smooth-scrolling', `--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`,
        ...(process.env.XOD_CHROME_ARGS ? process.env.XOD_CHROME_ARGS.split(' ') : [])],
    });
    try {
      const server = makeServer();
      await routeMock(ctx, server, { csp: STRICT_CSP });
      const page = ctx.pages()[0] || (await ctx.newPage());
      const errors = watchErrors(page);
      const violations = [];
      page.on('console', (m) => { if (/Content Security Policy|Refused to/i.test(m.text())) violations.push(m.text()); });
      await page.goto('https://x.com/home?xlang=en', { waitUntil: 'load' });
      await page.waitForSelector('#xod-chip', { timeout: 10000, state: 'attached' });
      await until(page, () => document.getElementById('xod-chip').dataset.state === 'on', null, 10000);

      // the end of the batch: parked, the server is not asked
      await until(page, () => window.__mock.info().items >= 20, null, 6000);
      for (let k = 0; k < 3; k++) { await page.evaluate(() => window.__mock.scrollToEnd()); await sleep(150); }
      await until(page, () => document.getElementById('xod-chip').dataset.state === 'waiting' || document.getElementById('xod-gate').classList.contains('xod-on'), null, 6000);
      await sleep(800);
      eq(cursorReqs(server).length, 0, 'next-page requests that reached the server');
      assert(await panelVisible(page), 'panel not shown by the packaged extension');

      const diag = await packagedDiag(page);
      assert(diag.includes(`via ${via}`), `the hook should have come in via "${via}":\n${diag.split('\n').slice(0, 5).join('\n')}`);
      assert(diag.includes(`injected: ${injected}`), `injected should be ${injected}:\n${diag.split('\n').slice(0, 5).join('\n')}`);
      assert(/page structure: main=1\/1 primaryColumn=1 tablists=\[2\/sel0\]/.test(diag), 'the diagnostics should describe the page structure');

      // the themes in the shipped build, under the page's strict policy: the picker is there (the files load in the right
      // order), a theme is chosen and painted, and the panel keeps working with it
      await page.click('#xod-gate-settings');
      eq(await page.evaluate(() => [...document.querySelectorAll('.xod-swatch')].map((b) => b.dataset.theme)), THEMES.ids(), 'the theme picker in the shipped build');
      await page.click('.xod-swatch[data-theme="neon"]');
      await sleep(300);
      const neon = THEMES.get('neon').dark;
      eq(await page.evaluate(() => {
        const root = document.getElementById('xod-root');
        return {
          theme: root.getAttribute('data-theme'), scheme: root.style.getPropertyValue('color-scheme'),
          gateBg: getComputedStyle(document.getElementById('xod-gate')).backgroundColor, buttonBg: getComputedStyle(document.getElementById('xod-more')).backgroundColor,
          patterns: document.querySelectorAll('.xod-deco svg.xod-pattern').length, confetti: document.querySelectorAll('.xod-scene-burst .xod-bp').length,
        };
      }), { theme: 'neon', scheme: 'dark', gateBg: hexRgb(neon.bg), buttonBg: hexRgb(neon.accent), patterns: 1, confetti: 16 }, 'the neon theme in the shipped build');

      // a theme of my own in the shipped build, under the same policy: imported, changed in the editor, saved, painted
      // (all of it through the style object and the extension's own style sheet, so the policy has nothing to refuse)
      const switchBg = () => page.evaluate(() => getComputedStyle(document.getElementById('xod-switch')).backgroundColor);
      await page.click('#xod-th-import');
      await page.fill('#xod-code', JSON.stringify({ ...ownBase(), id: 'pk', name: 'Pk' }));
      await page.click('#xod-code-add');
      await sleep(400);
      eq([await page.getAttribute('#xod-root', 'data-theme'), await switchBg()], ['pk', hexRgb('#aa2255')], 'a theme of my own, imported in the shipped build');
      await page.click('#xod-th-custom');
      await sleep(200);
      await page.fill('#xod-ed-name', 'Pk two');
      await page.fill('#xod-c-accent', '#2255aa');
      await sleep(100);
      eq(await page.evaluate(() => [getComputedStyle(document.getElementById('xod-prev')).backgroundColor, getComputedStyle(document.querySelector('#xod-prev .xod-pbtn')).backgroundColor]),
        [hexRgb(ownBase().light.bg), hexRgb('#2255aa')], 'the preview of the editor in the shipped build');
      await page.click('#xod-ed-save');
      await sleep(400);
      eq([await page.getAttribute('#xod-root', 'data-theme'), await switchBg(), await page.evaluate(() => document.querySelector('.xod-swatch[data-theme="pk"] .xod-sw-name').textContent)],
        ['pk', hexRgb('#2255aa'), 'Pk two'], 'changed in place and saved');
      eq(await page.evaluate(() => localStorage.getItem('xod-themes')), null, 'the page storage must stay untouched by themes too');
      await page.click('#xod-close');

      await page.click('#xod-more');
      await until(page, () => window.__mock.info().items >= 40, null, 6000);
      eq(cursorReqs(server).length, 1, 'requests after the press');

      if (full) {
        // a second tab, opened BEFORE the settings change, must follow it live
        const early = await ctx.newPage();
        await early.goto('https://x.com/home?xlang=en', { waitUntil: 'load' });
        await early.waitForSelector('#xod-chip', { timeout: 10000, state: 'attached' });
        await until(early, () => document.getElementById('xod-chip').dataset.state === 'on', null, 10000);
        await page.bringToFront();

        // a theme of my own travels through chrome.storage like the settings: made, changed and deleted here, followed there
        const otherBg = () => early.evaluate(() => getComputedStyle(document.getElementById('xod-switch')).backgroundColor);
        eq([await early.getAttribute('#xod-root', 'data-theme'), await otherBg()], ['pk', hexRgb('#2255aa')], 'a tab opened later wears the saved theme of mine');
        await page.click('#xod-gear');
        await page.click('#xod-th-import');
        await page.fill('#xod-code', JSON.stringify({ ...ownBase(), id: 'live', name: 'Live', light: { ...ownBase().light, accent: '#118833' } }));
        await page.click('#xod-code-add');
        await sleep(500);
        eq([await early.getAttribute('#xod-root', 'data-theme'), await otherBg()], ['live', hexRgb('#118833')], 'made here: the other tab wears it');
        await page.click('#xod-th-custom');
        await page.fill('#xod-c-accent', '#cc6600');
        await page.click('#xod-ed-save');
        await sleep(500);
        eq(await otherBg(), hexRgb('#cc6600'), 'changed here: the other tab paints the new colour');
        await page.click('#xod-th-custom');
        await page.click('#xod-ed-delete');
        await page.click('#xod-ed-delete');
        await sleep(500);
        eq([await early.getAttribute('#xod-root', 'data-theme'), await early.evaluate(() => document.querySelectorAll('.xod-swatch[data-theme="live"]').length)], ['default', 0], 'deleted here: the other tab falls back to the default look');
        await page.click('#xod-close');

        // settings go to chrome.storage.local (not to the page's localStorage) and reach the other tab
        await page.click('#xod-gear');
        await page.click('.xod-swatch[data-theme="midnight"]');
        await sleep(500);
        eq(await early.getAttribute('#xod-root', 'data-theme'), 'midnight', 'an already-open tab did not follow the theme change');
        await page.click('#xod-switch');
        await sleep(500);
        eq(await page.evaluate(() => localStorage.getItem('xod-settings')), null, 'the page storage must stay untouched');
        eq(await early.getAttribute('#xod-chip', 'data-state'), 'off', 'an already-open tab did not follow the settings change');
        await early.bringToFront();
        for (let k = 0; k < 4; k++) { await early.evaluate(() => window.__mock.scrollToEnd()); await sleep(350); }
        assert(cursorReqs(server).length >= 2, 'with the extension off the other tab should load pages freely');

        // a brand-new tab: the saved choice comes back from chrome.storage.local
        const page2 = await ctx.newPage();
        await page2.goto('https://x.com/home?xlang=en', { waitUntil: 'load' });
        await page2.waitForSelector('#xod-chip', { timeout: 10000, state: 'attached' });
        await sleep(500);
        eq(await page2.getAttribute('#xod-chip', 'data-state'), 'off', 'saved choice not restored from extension storage');
        eq(await page2.getAttribute('#xod-root', 'data-theme'), 'midnight', 'the saved theme was not restored from extension storage');

        // the language picker works in the shipped build, every language under its own name
        await page2.click('#xod-gear');
        const options = await page2.evaluate(() => [...document.querySelectorAll('#xod-lang option')].map((o) => o.textContent));
        eq(options, ['Auto', ...Object.keys(LOCALES).map((c) => LOCALES[c]._name)], 'language picker in the shipped build');
        await page2.selectOption('#xod-lang', 'tr');
        await sleep(200);
        eq(await page2.getAttribute('#xod-root', 'dir'), 'ltr', 'Turkish direction');
        eq(await page2.textContent('#xod-sheet .xod-h'), LOCALES.tr.title, 'Turkish settings title');
        await page2.selectOption('#xod-lang', 'ar');
        await sleep(200);
        eq(await page2.getAttribute('#xod-root', 'dir'), 'rtl', 'Arabic direction');
      }

      eq(violations, [], 'Content-Security-Policy violations');
      noErrors(errors);
    } finally {
      await ctx.close();
      fs.rmSync(userData, { recursive: true, force: true });
    }
  }

  const tmpCopy = (from) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xod-pkg-'));
    fs.cpSync(from, dir, { recursive: true });
    return dir;
  };
  const DIST = path.join(ROOT, 'dist');
  const CHROMIUM_DIR = process.env.XOD_EXT_DIR || path.join(DIST, 'chromium');
  const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

  await test('PACKAGED chromium build under a strict CSP: the hook comes from the manifest, next page parked, button releases, settings shared, languages work', async () => {
    await packagedRun(CHROMIUM_DIR, { full: true, via: 'manifest', injected: false });
  });

  await test('PACKAGED chromium zip (the file that is shipped): unpacked and run, same behaviour', async () => {
    const zip = path.join(DIST, `ondemand-for-x-${VERSION}-chromium.zip`);
    assert(fs.existsSync(zip), 'run `node tools/build.js` first');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xod-zip-'));
    try {
      require('child_process').execFileSync('unzip', ['-q', zip, '-d', dir]);
      assert(fs.existsSync(path.join(dir, 'manifest.json')), 'manifest.json must be at the root of the zip');
      await packagedRun(dir, { full: false, via: 'manifest', injected: false });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await test('PACKAGED fallback: a browser that ignores "world": "MAIN" (the hook runs in the extension\'s world, does nothing) gets the same file as a <script> tag and works', async () => {
    const dir = tmpCopy(path.join(DIST, 'chromium'));
    try {
      const mf = path.join(dir, 'manifest.json');
      const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
      let n = 0;
      for (const cs of m.content_scripts) if (cs.world) { delete cs.world; n++; }
      eq(n, 1, 'page-world entries removed from the copy');
      fs.writeFileSync(mf, JSON.stringify(m));
      await packagedRun(dir, { full: false, via: 'script tag', injected: true });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await test('PACKAGED firefox build, loaded in Chromium (checks its files and the shared logic, NOT Firefox itself): same behaviour', async () => {
    const dir = path.join(DIST, 'firefox');
    assert(fs.existsSync(path.join(dir, 'manifest.json')), 'run `node tools/build.js` first');
    await packagedRun(dir, { full: false, via: 'manifest', injected: false });
  });

  /* ───────────────────────────── summary ───────────────────────────── */
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}

// `node test/run-tests.cjs` runs the suite; other scripts (tools/screenshots.cjs) can require() the helpers
if (require.main === module) main().catch((e) => { console.error('RUNNER CRASHED', e); process.exit(2); });
module.exports = { chromium, CHROME, openHome, gotoEnd, sleep, panelVisible, until, st };
