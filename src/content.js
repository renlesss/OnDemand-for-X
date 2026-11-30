/*
 * OnDemand for X — content script (extension side)
 *
 * X's Home feed asks the server for the next page of posts by itself as you scroll.
 * This extension parks that one request (see hook.js, which runs inside X's page)
 * until you press "load a new batch". Until then X's server is never asked, so no
 * posts are sent to you that you did not ask for. Nothing is hidden.
 *
 * This file is the extension's side: it injects hook.js, keeps the settings, shows
 * the small status chip, the "batch finished" panel with its button, and a
 * diagnostics screen. It makes no network requests and sends no data anywhere.
 *
 * Works as a Manifest V3 or V2 content script (run_at: document_start).
 * Every failure path fails OPEN: if anything is wrong, X behaves as if the
 * extension were not installed.
 */
(() => {
  'use strict';

  if (window.__xodBooted) return;
  window.__xodBooted = true;

  /* ────────────────────────── configuration ────────────────────────── */

  const VERSION = '1.0.0';
  const STORAGE_KEY = 'xod-settings';
  const THEMES_KEY = 'xod-themes';           // the person's own themes: { v: 1, list: [...] }, each one checked again when it is read
  const DEFAULTS = { enabled: true, lang: 'auto', theme: 'default' };
  const CH = 'xod-1';                       // message channel shared with hook.js
  const HOOK_FILE = 'hook.js';

  const ROUTE_POLL_MS = 400;                 // SPA route changes / late mounting are detected by polling
  const SCROLL_THROTTLE_MS = 60;
  const SHOW_PANEL_WITHIN_PX = 320;          // show the panel when the end of the posts is this close
  const HIDE_PANEL_BEYOND_PX = 520;          // hide it again when the end is this far away
  const HOOK_FALLBACK_MS = 400;              // the manifest's page-world copy of the hook answers at once; if not, add it as a <script> tag
  let HOOK_GRACE_MS = 4000;                  // the hook must answer within this time
  let MAIN_MISSING_MS = 6000;                // parked request but no page structure to attach the interface to: let X load it
  let SILENT_AFTER_MS = 15000;               // on /home with no timeline request seen at all after this long: warn
  const FAIL_NOTICE_MS = 12000;
  const PRESS_TIMEOUT_MS = 6000;             // the button is usable again if the hook never answers a press

  const SVG_NS = 'http://www.w3.org/2000/svg';

  // The themes (themes.js and scenes.js load before this file). Without them the extension simply keeps its default look.
  const Themes = (typeof globalThis !== 'undefined' && globalThis.__xodThemes) || null;
  const Scenes = (typeof globalThis !== 'undefined' && globalThis.__xodScenes) || null;

  // The texts live in locales/*.json. tools/build.js turns them into i18n.js, which the manifest loads before this file.
  const I18N = (typeof globalThis !== 'undefined' && globalThis.__xodI18n) || { order: ['en'], names: { en: 'English' }, t: { en: { dir: 'ltr' } } };
  const LANGS = I18N.order;
  const TABLE = {};
  for (const code of LANGS) TABLE[code] = Object.assign({}, I18N.t.en || {}, I18N.t[code]);   // a missing text falls back to English

  const DEBUG = (() => {
    try { return localStorage.getItem('xod-debug') === '1'; } catch (e) { return false; }
  })();
  const log = (...args) => { if (DEBUG) console.debug('[xod]', ...args); };

  /* ───────────────────────────── state ───────────────────────────── */

  let settings = { ...DEFAULTS };
  const hook = {
    ready: false,
    failed: false,          // the hook script could not be loaded into the page
    injected: false,        // this script added hook.js to the page as a <script> tag (the manifest's own copy did not answer)
    via: '',                // how the running hook reached the page, as the hook itself reports it
    held: [],               // parked requests, as reported by the hook
    inflight: 0,            // released requests that have not finished yet
    stats: null,
    log: null,              // last diagnostics snapshot
    lastFail: 0,
    t0: Date.now(),
  };
  let ui = null;
  let scroller = null;       // null = the window scrolls; otherwise an inner element
  let panelOn = false;
  let pressed = false;       // the button was pressed, the hook has not answered yet
  let relSeq = 0;            // number of release commands sent; the hook echoes the last one it handled
  let lastRoute = location.pathname;
  let lastModal = false;
  let homeSince = 0;
  let booted = false;
  let tickTimer = 0;
  let tickCount = 0;
  let mainMissingSince = 0;  // on /home without the page structure the interface attaches to
  let failOpen = false;      // the hook was told to let everything through because the interface cannot be shown
  const seenAt = new Map();  // parked request id -> index of the tab that was selected when the interface first saw it
  let xDark = false;         // X itself is shown dark (dim or lights out): a theme that follows X takes its dark colours
  let themeKey = '';         // which theme, in which shade, is painted now
  let themeRef = null;       // that theme's object (an edited theme keeps its id but is a new object)
  let custom = [];           // the person's own themes (checked, frozen), in the order they were added
  let studio = null;         // the import / export panel and the editor (see "my themes")
  let themeError = '';       // what went wrong the last time a theme was painted ('' = nothing; the diagnostics show it)
  let decoKey = '';          // the pattern behind the panel's content
  let sceneKey = '';         // the animated scene on the panel
  let scene = null;          // { el, place, pointer? } of that scene
  let enterKind = 'none';    // how the panel appears (see themes.js)
  let pointerOn = false;     // a scene that looks at the pointer is listening to it
  let pointerRaf = 0;
  let pointerXY = null;

  /* ───────────────────────────── helpers ───────────────────────────── */

  const isHome = () => (location.pathname.replace(/\/+$/, '') || '/') === '/home';

  // A language tag as X or the browser writes it ("pt-PT", "zh-Hant", "ar-SA", "in") -> one of our codes, or ''.
  function matchLang(tag) {
    const t = String(tag || '').toLowerCase().replace(/_/g, '-');
    if (!t) return '';
    const exact = LANGS.find((c) => c.toLowerCase() === t);
    if (exact) return exact;
    const parts = t.split('-');
    const primary = parts[0] === 'in' ? 'id' : parts[0];                     // "in" is the old code of Indonesian
    if (primary === 'zh') {                                                    // Traditional for Taiwan, Hong Kong, Macau or "Hant", else Simplified
      const code = parts.some((x) => x === 'tw' || x === 'hk' || x === 'mo' || x === 'hant') ? 'zh-TW' : 'zh-CN';
      return LANGS.includes(code) ? code : '';
    }
    return LANGS.find((c) => c.toLowerCase() === primary) || LANGS.find((c) => c.toLowerCase().split('-')[0] === primary) || '';
  }

  // "auto": the language X itself is shown in, else the browser's languages in their order, else English
  function lang() {
    if (LANGS.includes(settings.lang)) return settings.lang;
    const wanted = [document.documentElement.getAttribute('lang') || ''].concat(Array.from(navigator.languages || []), [navigator.language || '']);
    for (const w of wanted) {
      const code = matchLang(w);
      if (code) return code;
    }
    return 'en';
  }
  const T = () => TABLE[lang()] || TABLE.en || {};

  function h(tag, props, ...kids) {
    const node = document.createElement(tag);
    if (props) for (const k of Object.keys(props)) node.setAttribute(k, props[k]);
    for (const kid of kids) node.append(kid);
    return node;
  }

  function svg(tag, props, ...kids) {
    const node = document.createElementNS(SVG_NS, tag);
    if (props) for (const k of Object.keys(props)) node.setAttribute(k, props[k]);
    for (const kid of kids) node.append(kid);
    return node;
  }

  // a small "sliders" icon, drawn instead of an emoji so it looks the same everywhere
  function slidersIcon() {
    const line = (y) => svg('line', { x1: '4', y1: String(y), x2: '20', y2: String(y) });
    const knob = (cx, cy) => svg('circle', { cx: String(cx), cy: String(cy), r: '2.3', class: 'xod-knob' });
    return svg('svg', {
      viewBox: '0 0 24 24', width: '18', height: '18', fill: 'none', stroke: 'currentColor',
      'stroke-width': '2', 'stroke-linecap': 'round', 'aria-hidden': 'true', focusable: 'false',
    }, line(7), line(12), line(17), knob(9, 7), knob(15, 12), knob(8, 17));
  }

  function setText(node, text) {
    if (node.textContent !== text) node.textContent = text;
  }

  /* ───────────────────────────── settings ───────────────────────────── */

  // a theme by its id: one that ships with the extension, or one of the person's own
  const themeById = (id) => (Themes && typeof id === 'string' ? Themes.get(id) || custom.find((t) => t.id === id) || null : null);
  const allThemes = () => (Themes ? Themes.list().concat(custom) : []);

  function sanitize(raw) {
    const s = raw && typeof raw === 'object' ? raw : {};
    return {
      enabled: s.enabled === undefined ? DEFAULTS.enabled : !!s.enabled,
      lang: s.lang === 'auto' || LANGS.includes(s.lang) ? s.lang : DEFAULTS.lang,
      theme: typeof s.theme === 'string' && themeById(s.theme) ? s.theme : DEFAULTS.theme,   // an unknown theme is the default
    };
  }

  // the person's own themes as they were stored: every one is checked again, whatever is in there
  function readCustom(raw) {
    try { return Themes ? Themes.loadCustom(raw) : []; } catch (e) { return []; }
  }

  function hasExtStorage() {
    try {
      return !!(chrome && chrome.runtime && chrome.runtime.id && chrome.storage && chrome.storage.local);
    } catch (e) { return false; }
  }

  // Reads the settings and the person's own themes together: whether the chosen theme exists depends on the themes, so
  // they are read first and in the same breath (a theme that is not loaded yet would otherwise look like an unknown one).
  function loadSettings(cb) {
    const done = (rawSettings, rawThemes) => { custom = readCustom(rawThemes); cb(sanitize(rawSettings)); };
    if (hasExtStorage()) {
      try {
        chrome.storage.local.get([STORAGE_KEY, THEMES_KEY], (res) => {
          let a = null;
          let b = null;
          try { a = res && res[STORAGE_KEY]; b = res && res[THEMES_KEY]; } catch (e) { /* ignore */ }
          done(a, b);
        });
        return;
      } catch (e) { /* fall through to localStorage */ }
    }
    let a = null;
    let b = null;
    try { a = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null'); } catch (e) { /* ignore */ }
    try { b = JSON.parse(localStorage.getItem(THEMES_KEY) || 'null'); } catch (e) { /* ignore */ }
    done(a, b);
  }

  function persistSettings() {
    if (hasExtStorage()) {
      try { chrome.storage.local.set({ [STORAGE_KEY]: { ...settings } }); return; } catch (e) { /* fall through */ }
    }
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(settings)); } catch (e) { /* ignore */ }
  }

  // writes the items; done(true) once they are stored, done(false) when the browser refused (storage full)
  function writeStore(items, done) {
    if (hasExtStorage()) {
      try {
        chrome.storage.local.set(items, () => {
          let err = null;
          try { err = chrome.runtime.lastError; } catch (e) { err = e; }
          done(!err);
        });
        return;
      } catch (e) { /* fall through to localStorage */ }
    }
    try {
      for (const k of Object.keys(items)) localStorage.setItem(k, JSON.stringify(items[k]));
      done(true);
    } catch (e) { done(false); }
  }

  // Saves the person's themes and / or the settings in ONE write, and changes what is shown only once the write worked,
  // so a refused write (storage full) leaves everything as it was: done(false).
  function saveAll(next, done) {
    const items = {};
    if (next.custom) items[THEMES_KEY] = { v: 1, list: next.custom };      // the themes first: another tab must know a theme before it is told to use it
    if (next.settings) items[STORAGE_KEY] = { ...next.settings };
    writeStore(items, (ok) => {
      if (ok) {
        if (next.custom) custom = next.custom;
        applySettings(sanitize(next.settings || settings), false);          // draws what changed (also when only the themes did)
      }
      done(ok);
    });
  }

  function applySettings(next, persist) {
    const prev = settings;
    settings = next;
    if (persist) persistSettings();
    if (prev.enabled !== next.enabled) sendConfig();
    renderUI();
    scheduleTick();
  }

  /* ───────────────────────────── talking to the hook ───────────────────────────── */

  function toHook(msg) {
    try {
      window.postMessage({ __xod: CH, from: 'ui', ...msg }, location.origin);
    } catch (e) { /* ignore */ }
  }

  function sendConfig() {
    toHook({ type: 'config', enabled: settings.enabled && !failOpen });
  }

  function requestLog() {
    toHook({ type: 'getlog' });
  }

  // For each parked request: which tab was selected when the interface first heard of it. A request is parked because
  // X asked for the next page of the feed that is on screen, so this says which tab it belongs to, whatever the tab
  // strip's order is (see waitingEntries).
  function noteHeld() {
    const f = tabNow();
    const alive = new Set();
    for (const e of hook.held) {
      alive.add(e.id);
      if (!seenAt.has(e.id)) seenAt.set(e.id, f ? f.i : null);
    }
    for (const id of Array.from(seenAt.keys())) if (!alive.has(id)) seenAt.delete(id);
  }

  function onMessage(ev) {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || d.__xod !== CH || d.from !== 'hook') return;
    if (d.type === 'ping') {                      // the hook asks whether anybody can still press the button: yes, at once
      toHook({ type: 'pong' });
      return;
    }
    if (d.type === 'ready') {
      hook.ready = true;
      if (typeof d.via === 'string') hook.via = d.via;
      sendConfig();
    } else if (d.type === 'state') {
      hook.ready = true;
      hook.held = Array.isArray(d.held) ? d.held.filter((e) => e && typeof e === 'object').slice(0, 50) : [];
      noteHeld();
      hook.inflight = Number(d.inflight) || 0;
      hook.stats = d.stats && typeof d.stats === 'object' ? d.stats : hook.stats;
      if ((Number(d.ack) || 0) >= relSeq) pressed = false;
      if (d.gone === true) sendConfig();          // the hook let everything through because it heard nothing from us: say that we are here
    } else if (d.type === 'done') {
      if (d.ok === false) hook.lastFail = Date.now();
      setTimeout(scheduleTick, FAIL_NOTICE_MS + 60);
    } else if (d.type === 'log') {
      hook.log = d;
      renderDiag();
    }
    scheduleTick(0);
  }

  // The hook has to run in X's own page. The manifest asks the browser to do that (a content script of the page's world,
  // which no page policy can block and which is in place before X's first script). This is the fallback for browsers that
  // ignore that setting: the same file, added to the page as a <script> tag.
  function injectHook() {
    if (!hasExtStorage()) return;                 // not running as an extension (e.g. a test page loads the hook itself)
    if (hook.injected || hook.ready) return;
    try {
      const parent = document.head || document.documentElement;
      if (!parent) {                                // (not expected at document_start) try again once the parser made one
        document.addEventListener('readystatechange', injectHook, { once: true });
        return;
      }
      const s = document.createElement('script');
      s.src = chrome.runtime.getURL(HOOK_FILE);
      s.onload = () => s.remove();
      s.onerror = () => { hook.failed = true; s.remove(); scheduleTick(); };
      parent.appendChild(s);
      hook.injected = true;
    } catch (e) {
      hook.failed = true;
    }
  }

  // ask the hook to introduce itself a few times (it may have started before we listened)
  function sayHello() {
    let n = 0;
    const timer = setInterval(() => {
      if (hook.ready || ++n > 16) { clearInterval(timer); return; }
      toHook({ type: 'hello' });
    }, 250);
    toHook({ type: 'hello' });
  }

  /* ───────────────────────── scrolling abstraction ───────────────────────── */

  const rootEl = () => document.scrollingElement || document.documentElement;

  function scrollTop() {
    return scroller ? scroller.scrollTop : (window.scrollY || rootEl().scrollTop || 0);
  }
  function viewportH() {
    return scroller ? scroller.clientHeight : (window.innerHeight || rootEl().clientHeight);
  }

  // Does the window itself scroll (the normal case on X)? An element that is taller
  // than the screen is not enough: html/body can be overflow:hidden, with an inner
  // element doing the scrolling.
  function windowScrolls() {
    let overflow = getComputedStyle(document.documentElement).overflowY;
    if (overflow === 'visible' && document.body) overflow = getComputedStyle(document.body).overflowY;
    if (overflow === 'hidden' || overflow === 'clip') return false;
    const root = rootEl();
    return root.scrollHeight > root.clientHeight + 4;
  }

  function pickScroller(ref) {
    if (windowScrolls()) { scroller = null; return; }
    if (scroller && scroller.isConnected && scroller.scrollHeight > scroller.clientHeight + 4) return;
    scroller = null;
    let p = ref && ref.parentElement;
    while (p) {
      const oy = getComputedStyle(p).overflowY;
      if ((oy === 'auto' || oy === 'scroll' || oy === 'overlay') && p.scrollHeight > p.clientHeight + 4) {
        scroller = p;
        return;
      }
      if (p === document.documentElement) break;
      p = p.parentElement;
    }
  }

  // Where do the loaded posts end? X lays the posts out as cells of one container (a virtual list: only
  // some cells are really in the page, but the container is as tall as all of them). The bottom edge of
  // that container is the end of the posts, wherever the rest of the page happens to end.
  // Returns { bottom (a viewport coordinate), box (the container) }, or null when no cells are found.
  function postsEnd(main) {
    const col = (main && main.querySelector('[data-testid="primaryColumn"]')) || main;
    if (!col) return null;
    const cells = col.querySelectorAll('[data-testid="cellInnerDiv"]');
    if (!cells.length) return null;
    const last = cells[cells.length - 1];
    let box = cells[0].parentElement;
    while (box && box !== col && !box.contains(last)) box = box.parentElement;
    if (box === col) box = null;
    let bottom = -Infinity;
    for (const c of cells) bottom = Math.max(bottom, c.getBoundingClientRect().bottom);
    if (box) bottom = Math.max(bottom, box.getBoundingClientRect().bottom);
    return { bottom, box };
  }

  // the height of the scrollable page without the room we add ourselves (used when the cells are not found)
  function pageEnd() {
    const sp = ui && ui.spacer;
    if (!sp || !sp.classList.contains('xod-on')) return rootEl().scrollHeight;
    sp.style.display = 'none';
    const h = rootEl().scrollHeight;
    sp.style.display = '';
    return h;
  }

  // distance between the bottom of the screen and the end of the loaded posts
  function distanceToEnd(end) {
    const vh = viewportH();
    if (scroller) return scroller.scrollHeight - (scroller.scrollTop + vh);
    if (end) return end.bottom - vh;
    return pageEnd() - (scrollTop() + vh);
  }

  function modalOpen() {
    for (const el of document.querySelectorAll('[aria-modal="true"]')) {
      if (el.getClientRects().length) return true;
    }
    return false;
  }

  /* ───────────────────────────── which timeline? ───────────────────────────── */

  // "For you" is X's HomeTimeline, "Following" is HomeLatestTimeline. The tab strip tells which is on screen.
  // null = cannot tell (then any parked request counts); 'other' = a pinned list or any further tab, which this
  // extension does not touch (nothing is parked for it, so no panel).
  function findMain() {
    return document.querySelector('main[role="main"]') || document.querySelector('main') || document.querySelector('[data-testid="primaryColumn"]');
  }

  function pickTabs(lists) {
    for (const list of lists) {
      const tabs = Array.from(list.querySelectorAll('[role="tab"]'));
      if (tabs.length < 2) continue;
      const i = tabs.findIndex((t) => t.getAttribute('aria-selected') === 'true');
      if (i >= 0) return { n: tabs.length, i };
    }
    return null;
  }

  function findTabs() {
    const scopes = [
      document.querySelector('main[role="main"] [data-testid="primaryColumn"]'),
      document.querySelector('[data-testid="primaryColumn"]'),
      document.querySelector('main[role="main"]') || document.querySelector('main'),
    ];
    for (const scope of scopes) {
      if (!scope) continue;
      const r = pickTabs(scope.querySelectorAll('[role="tablist"]'));
      if (r) return { ...r, sure: true };
    }
    const r = pickTabs(document.querySelectorAll('[role="tablist"]'));      // markup we do not know: any tab strip on the page
    return r ? { ...r, sure: false } : null;
  }

  function tabNow() {
    try { return findTabs(); } catch (e) { return null; }
  }

  function activeOp() {
    const f = tabNow();
    if (!f) return null;
    if (f.i === 0) return 'HomeTimeline';
    if (f.i === 1) return 'HomeLatestTimeline';
    return f.sure ? 'other' : null;
  }

  // The parked requests that belong to the timeline on screen.
  function waitingEntries() {
    const op = activeOp();
    if (op === 'other') return [];
    const same = hook.held.filter((e) => !op || e.op === op);
    if (same.length || !op) return same;
    // The tab strip names one timeline, but X parked a request for the other one while this very tab was selected: the
    // order of the tabs is not what we assume (X changed it). Trust what X did, not what the strip suggests, so that a
    // parked request is never left without a button. (A tab we could not read when the request appeared counts too.)
    const f = tabNow();
    return f ? hook.held.filter((e) => { const at = seenAt.get(e.id); return at == null || at === f.i; }) : [];
  }

  const waitingCount = () => waitingEntries().length;

  // which timeline the button serves (null: the newest parked request, whichever timeline it is for)
  function releaseOp() {
    const op = activeOp();
    if (op === 'other') return null;
    if (op && !hook.held.some((e) => e.op === op)) {          // the case described in waitingEntries
      const list = waitingEntries();
      if (list.length) return list[list.length - 1].op;
    }
    return op;
  }

  function chipState() {
    if (!settings.enabled) return 'off';
    if (hook.failed || (!hook.ready && Date.now() - hook.t0 > HOOK_GRACE_MS)) return 'broken';
    if (!hook.ready) return 'starting';
    if (hook.inflight > 0 || pressed) return 'loading';
    if (Date.now() - hook.lastFail < FAIL_NOTICE_MS) return 'failed';
    if (waitingCount() > 0) return 'waiting';
    const s = hook.stats;
    if (s && homeSince && s.seen === 0 && s.late === 0 && Date.now() - homeSince > SILENT_AFTER_MS) return 'silent';
    return 'on';
  }

  /* ───────────────────────────── the panel ───────────────────────────── */

  function setPanel(on) {
    const was = panelOn;
    panelOn = on;
    if (!ui) return;
    ui.gate.classList.toggle('xod-on', on);
    ui.root.classList.toggle('xod-gating', on);       // the panel has its own settings link: hide the chip
    if (!on) ui.gate.classList.toggle('xod-hot', false);        // "the pointer is on the button" cannot outlive the panel (a blur may never come)
    if (on !== was) { if (on) playEnter(); syncPointer(); }
  }

  // While a page is waiting, the container of the posts is watched: when it changes size (images
  // loading, X re-measuring posts) the end moves, and the room below it has to follow.
  let listWatch = null;
  function watchList(box) {
    if (listWatch && listWatch.box === box) return;
    unwatchList();
    if (!box || typeof ResizeObserver !== 'function') return;
    try {
      const ro = new ResizeObserver(() => scheduleTick());
      ro.observe(box);
      listWatch = { box, ro };
    } catch (e) { listWatch = null; }
  }
  function unwatchList() {
    if (!listWatch) return;
    try { listWatch.ro.disconnect(); } catch (e) { /* ignore */ }
    listWatch = null;
  }

  // Keeps the page scrollable far enough to bring the last post above the panel. The spacer is positioned
  // (absolutely, in document coordinates) right at the end of the posts, so it works however X's page is
  // built around the list.
  // The room kept free under the last post, so the panel (and a creature that looks over its edge) never covers it: the
  // usual 300px of the style sheet, or more when the panel is taller than that (a long translation on a narrow screen,
  // an hourglass above the title). Only the panel's layout height is read, so a running entrance motion does not matter.
  const SPACER_MIN_PX = 300;
  function spacerHeight() {
    const room = ui.gate.offsetHeight + (parseFloat(getComputedStyle(ui.gate).bottom) || 0);
    const peek = scene && scene.place === 'peek' ? scene.el.offsetHeight : 0;
    return Math.max(SPACER_MIN_PX, Math.ceil(room + peek + 6));
  }

  function setSpacer(on, end) {
    if (!ui) return;
    ui.spacer.classList.toggle('xod-on', on);
    if (!on) {
      unwatchList();
      if (ui.spacer.style.height) ui.spacer.style.removeProperty('height');         // the room a tall panel needed must not stay behind
      return;
    }
    if (scroller) return;
    watchList(end && end.box);
    const y = end ? end.bottom + scrollTop() : pageEnd();
    const top = `${Math.max(0, Math.round(y))}px`;
    if (ui.spacer.style.top !== top) ui.spacer.style.top = top;
    const need = spacerHeight();
    if (need > SPACER_MIN_PX) {
      const height = `${need}px`;
      if (ui.spacer.style.height !== height) ui.spacer.style.height = height;
    } else if (ui.spacer.style.height) ui.spacer.style.removeProperty('height');
  }

  function updatePanel(main) {
    const want = settings.enabled && hook.ready && (waitingCount() > 0 || hook.inflight > 0 || pressed);
    if (!want) { setSpacer(false); setPanel(false); return; }
    const end = scroller ? null : postsEnd(main);
    setSpacer(true, end);
    const dist = distanceToEnd(end);
    setPanel(panelOn ? dist < HIDE_PANEL_BEYOND_PX : dist < SHOW_PANEL_WITHIN_PX);
  }

  function releaseNow() {
    if (pressed || hook.inflight > 0) return;
    pressed = true;
    const mine = ++relSeq;
    toHook({ type: 'release', op: releaseOp(), seq: mine });
    setTimeout(() => { if (pressed && relSeq === mine) { pressed = false; scheduleTick(); } }, PRESS_TIMEOUT_MS);   // the hook never answered
    renderPanel();
    renderChip();
  }

  /* ───────────────────────────── interface ───────────────────────────── */

  function buildUI() {
    const root = h('div', { id: 'xod-root' });

    const gear = h('button', { id: 'xod-gear', type: 'button' }, slidersIcon());
    const status = h('span', { id: 'xod-count' });
    const chip = h('div', { id: 'xod-chip' }, gear, status);

    const gTitle = h('div', { class: 'xod-title' });
    const gHint = h('div', { class: 'xod-hint' });
    const more = h('button', { id: 'xod-more', type: 'button' });
    const gSettings = h('button', { id: 'xod-gate-settings', type: 'button' });
    const gate = h('div', { id: 'xod-gate', role: 'region' }, gTitle, gHint, more, gSettings);

    const sTitle = h('div', { class: 'xod-h' });
    const close = h('button', { id: 'xod-close', type: 'button' }, '×');
    const sw = h('button', { id: 'xod-switch', type: 'button', role: 'switch' });
    const swLabel = h('span', { class: 'xod-label' });
    const langLabel = h('span', { class: 'xod-label' });
    const langSel = h('select', { id: 'xod-lang' },
      h('option', { value: 'auto' }), ...LANGS.map((c) => h('option', { value: c }, I18N.names[c] || c)));   // each language under its own name

    const diagBox = h('details', { id: 'xod-diag-box' });
    const diagSum = h('summary');
    const diagHint = h('div', { class: 'xod-foot' });
    const diagPre = h('pre', { id: 'xod-diag' });
    const diagRefresh = h('button', { id: 'xod-diag-refresh', type: 'button' });
    const diagCopy = h('button', { id: 'xod-diag-copy', type: 'button' });
    diagBox.append(diagSum, diagHint, diagPre, h('div', { class: 'xod-diagbtns' }, diagRefresh, diagCopy));

    // the themes: one button per theme, each with a small preview of its colours
    const themeLabel = h('div', { class: 'xod-label', id: 'xod-theme-label' });
    const themeGrid = h('div', { id: 'xod-themes', role: 'radiogroup', 'aria-labelledby': 'xod-theme-label' });
    const themeSwatches = [];          // filled by syncSwatches(): the themes that ship with the extension, then the person's own
    // like any group of radio buttons: the arrow keys move from one theme to the next (and choose it), Home and End go to the ends
    themeGrid.addEventListener('keydown', (e) => {
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || !themeSwatches.length) return;
      const rtl = root.getAttribute('dir') === 'rtl';
      const step = { ArrowRight: rtl ? -1 : 1, ArrowLeft: rtl ? 1 : -1, ArrowDown: 1, ArrowUp: -1 }[e.key];
      const n = themeSwatches.length;
      const at = themeSwatches.findIndex((s) => s.btn === e.target);
      let to = -1;
      if (step && at >= 0) to = (at + step + n) % n;
      else if (e.key === 'Home') to = 0;
      else if (e.key === 'End') to = n - 1;
      if (to < 0) return;
      e.preventDefault();
      themeSwatches[to].btn.focus();
      applySettings({ ...settings, theme: themeSwatches[to].id }, true);
    });
    // the person's own themes: make one (starting from the chosen theme), bring one in, take the chosen one out
    const btnCustomize = h('button', { type: 'button', id: 'xod-th-custom', class: 'xod-tbtn' });
    const btnImport = h('button', { type: 'button', id: 'xod-th-import', class: 'xod-tbtn' });
    const btnExport = h('button', { type: 'button', id: 'xod-th-export', class: 'xod-tbtn' });
    const themeMsg = h('div', { id: 'xod-th-msg', class: 'xod-msg', role: 'status' });
    btnCustomize.addEventListener('click', () => openStudio('edit', btnCustomize));
    btnImport.addEventListener('click', () => openStudio('import', btnImport));
    btnExport.addEventListener('click', () => openStudio('export', btnExport));
    const themeBox = h('div', { class: 'xod-sub', id: 'xod-theme-box' }, themeLabel, themeGrid,
      h('div', { class: 'xod-toolbar' }, btnCustomize, btnImport, btnExport), themeMsg);
    const st = Themes ? buildStudio() : null;

    const foot = h('div', { class: 'xod-foot' });
    const rowSwitch = h('div', { class: 'xod-row' }, swLabel, sw);
    const rowLang = h('div', { class: 'xod-row' }, langLabel, langSel);
    const mainRows = [rowSwitch, rowLang, ...(Themes ? [themeBox] : []), diagBox, foot];      // what the settings sheet shows while the studio is closed
    const sheet = h('div', { id: 'xod-sheet', role: 'dialog' },
      h('div', { class: 'xod-row xod-head' }, sTitle, close),
      ...mainRows,
      ...(st ? [st.box] : []));                    // last, so the rows keep their places; while the studio is open the rows are hidden and it shows right under the title
    const backdrop = h('div', { id: 'xod-backdrop' });
    const spacer = h('div', { id: 'xod-spacer', 'aria-hidden': 'true' });

    root.append(chip, gate, backdrop, sheet, spacer);

    const openSheet = () => { sheet.classList.add('xod-open'); backdrop.classList.add('xod-open'); renderUI(); };
    const closeSheet = () => { sheet.classList.remove('xod-open'); backdrop.classList.remove('xod-open'); };
    gear.addEventListener('click', () => (sheet.classList.contains('xod-open') ? closeSheet() : openSheet()));
    gSettings.addEventListener('click', openSheet);
    close.addEventListener('click', closeSheet);
    backdrop.addEventListener('click', closeSheet);
    more.addEventListener('click', releaseNow);
    // the scenes on the panel notice when the pointer (or the keyboard) is on the button
    const hot = (on) => () => gate.classList.toggle('xod-hot', on);
    more.addEventListener('pointerenter', hot(true));
    more.addEventListener('pointerleave', hot(false));
    more.addEventListener('focus', hot(true));
    more.addEventListener('blur', hot(false));
    sw.addEventListener('click', () => applySettings({ ...settings, enabled: !settings.enabled }, true));
    langSel.addEventListener('change', () => applySettings({ ...settings, lang: langSel.value }, true));
    diagBox.addEventListener('toggle', () => { if (diagBox.open) { requestLog(); renderDiag(); } });
    diagRefresh.addEventListener('click', () => { requestLog(); renderDiag(); });
    diagCopy.addEventListener('click', () => copyDiag());
    // keep typing in our fields away from X's keyboard shortcuts
    root.addEventListener('keydown', (e) => e.stopPropagation());

    return {
      root, chip, gear, status, gate, gTitle, gHint, more, gSettings,
      sheet, backdrop, sTitle, close, sw, swLabel, langLabel, langSel, themeLabel, themeGrid, themeSwatches, deco: null,
      themeBox: Themes ? themeBox : null, btnCustomize, btnImport, btnExport, themeMsg, mainRows, st,
      diagBox, diagSum, diagHint, diagPre, diagRefresh, diagCopy, foot, spacer,
    };
  }

  function ensureUI() {
    if (ui && ui.root.isConnected) return;
    if (!ui) ui = buildUI();
    (document.body || document.documentElement).appendChild(ui.root);
    renderUI();
  }

  function showUI(on) {
    if (!ui) return;
    const want = on ? '' : 'none';
    if (ui.root.style.display !== want) { ui.root.style.display = want; syncPointer(); }      // hidden (X's own dialog): nothing to look at
  }

  function renderUI() {
    if (!ui) return;
    applyTheme();
    const tx = T();
    ui.root.setAttribute('dir', tx.dir);
    ui.root.setAttribute('lang', lang());
    ui.gear.setAttribute('aria-label', tx.settings);
    ui.gear.title = tx.settings;
    ui.gate.setAttribute('aria-label', tx.gateTitle);
    setText(ui.gTitle, tx.gateTitle);
    setText(ui.gHint, tx.gateHint);
    setText(ui.gSettings, tx.settings);
    setText(ui.sTitle, tx.title);
    ui.close.setAttribute('aria-label', tx.close);
    setText(ui.swLabel, tx.enabled);
    ui.sw.setAttribute('aria-checked', settings.enabled ? 'true' : 'false');
    ui.sw.setAttribute('aria-label', tx.enabled);
    setText(ui.langLabel, tx.language);
    setText(ui.langSel.firstElementChild, tx.langAuto);
    if (ui.langSel.value !== settings.lang) ui.langSel.value = settings.lang;
    setText(ui.diagSum, tx.diag);
    setText(ui.diagHint, tx.diagHint);
    setText(ui.diagRefresh, tx.diagRefresh);
    if (!ui.diagCopy.dataset.flash) setText(ui.diagCopy, tx.copy);
    setText(ui.foot, tx.foot);
    renderThemePicker();
    if (ui.themeBox) {
      setText(ui.btnCustomize, tx.thCustomize);
      setText(ui.btnImport, tx.thImport);
      setText(ui.btnExport, tx.thExport);
    }
    renderStudio();
    renderPanel();
    renderChip();
    renderDiag();
  }

  function renderPanel() {
    if (!ui) return;
    const tx = T();
    const busy = pressed || hook.inflight > 0;
    setText(ui.more, busy ? tx.fetching : tx.more);
    ui.more.disabled = busy;
    ui.gate.classList.toggle('xod-busy', busy);       // the scenes react to this
  }

  function renderChip() {
    if (!ui) return;
    const st = chipState();
    setText(ui.status, T()[`st_${st}`]);
    ui.chip.dataset.state = st;
    ui.chip.classList.toggle('xod-paused', st === 'off');
    ui.chip.classList.toggle('xod-warn', st === 'broken' || st === 'silent' || st === 'failed');
  }

  // Line the chip and the panel up with the feed column (not the whole window),
  // so on desktop they never cover X's own sidebar or message drawer.
  function positionUI(main) {
    if (!ui) return;
    const col = main.querySelector('[data-testid="primaryColumn"]') || main;
    const r = col.getBoundingClientRect();
    const vw = window.innerWidth || document.documentElement.clientWidth;
    let left = 0;
    let width = vw;
    if (r.width >= 240 && r.width <= vw + 1 && r.right > 0) {
      left = Math.max(0, r.left);
      width = Math.min(r.width, vw - left);
    }
    const L = `${Math.round(left)}px`;
    const W = `${Math.round(width)}px`;
    const s = ui.root.style;
    if (s.getPropertyValue('--xod-left') !== L) s.setProperty('--xod-left', L);
    if (s.getPropertyValue('--xod-width') !== W) s.setProperty('--xod-width', W);
  }

  // Match X's own theme (light / dim / lights-out), not the OS theme.
  function detectTheme() {
    if (!ui || !document.body) return;
    const bg = getComputedStyle(document.body).backgroundColor || '';
    const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
    if (!m) return;
    if (m[4] !== undefined && parseFloat(m[4]) === 0) return;
    const lum = (0.299 * m[1] + 0.587 * m[2] + 0.114 * m[3]) / 255;
    const dark = lum < 0.5;
    ui.root.classList.toggle('xod-dark', dark);
    if (dark !== xDark) { xDark = dark; applyTheme(); renderThemePicker(); }       // a theme that follows X changes shade with it
  }

  /* ───────────────────────────── themes ───────────────────────────── */

  const reducedMotion = () => {
    try { return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (e) { return false; }
  };

  // Paints the chosen theme. A theme only sets colours, shapes and a few decorations (custom properties through the
  // style object, which no page policy blocks, and two extra elements). The default theme sets nothing at all: the style
  // sheet's own values are its look. Whatever goes wrong, the interface goes back to that.
  function applyTheme() {
    if (!ui || !Themes) return;
    const theme = themeById(settings.theme) || Themes.get(Themes.DEFAULT_ID);
    const key = `${settings.theme}|${xDark ? 1 : 0}`;
    if (key === themeKey && theme === themeRef) return;       // (a theme that was edited keeps its id but is a new object)
    themeKey = key;
    themeRef = theme;
    try {
      paintTheme(Themes.resolve(theme, xDark));
      themeError = '';
    } catch (e) {
      themeError = String((e && e.message) || e).slice(0, 80);
      log('theme error', e);
      try { paintTheme(null); } catch (e2) { /* nothing more to do */ }
    }
  }

  // sets the theme's custom properties on an element's style (the ones that are not in `vars` are taken off)
  function paintVars(style, vars) {
    for (const name of Themes.VAR_NAMES) {
      const v = vars[name];
      if (v === undefined) { if (style.getPropertyValue(name)) style.removeProperty(name); }
      else if (style.getPropertyValue(name) !== v) style.setProperty(name, v);
    }
  }

  function paintTheme(r) {
    const style = ui.root.style;
    paintVars(style, r ? r.vars : {});
    if (r && !r.isDefault) style.setProperty('color-scheme', r.scheme);         // the colour of the language list and scroll bars
    else style.removeProperty('color-scheme');
    ui.root.setAttribute('data-theme', r ? r.id : Themes.DEFAULT_ID);
    mountDeco(r && r.pattern);
    mountScene(r && r.scene);
    enterKind = r ? r.enter : 'none';
  }

  function mountDeco(pattern) {
    const key = pattern ? JSON.stringify(pattern) : '';
    if (key === decoKey) return;
    decoKey = key;
    if (ui.deco) { ui.deco.remove(); ui.deco = null; }
    const drawn = pattern && Scenes ? Scenes.pattern(pattern) : null;
    if (!drawn) return;
    ui.deco = h('div', { class: 'xod-deco', 'aria-hidden': 'true' }, drawn);
    ui.gate.insertBefore(ui.deco, ui.gate.firstChild);
  }

  function mountScene(def) {
    const key = def ? JSON.stringify(def) : '';
    if (key === sceneKey) return;
    sceneKey = key;
    if (scene) { scene.el.remove(); scene = null; }
    const built = def && Scenes ? Scenes.scene(def) : null;
    if (built) {
      scene = built;
      if (built.place === 'top') ui.gate.insertBefore(built.el, ui.gTitle); else ui.gate.append(built.el);
    }
    syncPointer();
  }

  // the panel appears with the theme's motion (nothing moves when the system asks for less motion)
  function playEnter() {
    if (!ui || !Themes || enterKind === 'none' || typeof ui.gate.animate !== 'function' || reducedMotion()) return;
    const frames = Themes.enterFrames(enterKind);
    if (!frames.length) return;
    try { ui.gate.animate(frames, { duration: 420, easing: 'cubic-bezier(0.2, 0.8, 0.3, 1)' }); } catch (e) { /* only decoration */ }
  }

  // A scene that looks at the pointer listens to it only while the panel is on screen, and only once per frame.
  function onPointer(e) {
    pointerXY = [e.clientX, e.clientY];
    if (pointerRaf) return;
    pointerRaf = requestAnimationFrame(() => {
      pointerRaf = 0;
      if (scene && scene.pointer && pointerXY) scene.pointer(pointerXY[0], pointerXY[1]);
    });
  }

  function syncPointer() {
    const want = !!(panelOn && scene && scene.pointer && ui && ui.root.style.display !== 'none');
    if (want === pointerOn) return;
    pointerOn = want;
    if (want) window.addEventListener('pointermove', onPointer, { passive: true });
    else window.removeEventListener('pointermove', onPointer, false);
  }

  // one button per theme: the ones that ship with the extension, then the person's own (a button is kept while its theme is)
  function makeSwatch(t) {
    const prev = h('span', { class: 'xod-sw-prev' }, h('span', { class: 'xod-sw-l1' }), h('span', { class: 'xod-sw-l2' }), h('span', { class: 'xod-sw-b' }));
    const name = h('span', { class: 'xod-sw-name' });
    const btn = h('button', { type: 'button', class: 'xod-swatch', role: 'radio', 'data-theme': t.id }, prev, name);
    btn.addEventListener('click', () => applySettings({ ...settings, theme: t.id }, true));
    return { id: t.id, theme: t, btn, prev, name };
  }

  function syncSwatches() {
    const have = new Map(ui.themeSwatches.map((s) => [s.id, s]));
    const next = allThemes().map((t) => {
      const old = have.get(t.id);
      if (old) { old.theme = t; return old; }
      return makeSwatch(t);
    });
    if (next.length === ui.themeSwatches.length && next.every((s, i) => s === ui.themeSwatches[i])) return;
    ui.themeSwatches.length = 0;
    ui.themeSwatches.push(...next);
    ui.themeGrid.replaceChildren(...next.map((s) => s.btn));
  }

  function renderThemePicker() {
    if (!ui || !Themes || !ui.themeBox) return;
    syncSwatches();
    setText(ui.themeLabel, T().theme);
    for (const sw of ui.themeSwatches) {
      const id = sw.id;
      const pal = Themes.paletteOf(sw.theme, xDark).colors;
      const style = sw.prev.style;
      const want = { '--sw-bg': pal.bg, '--sw-border': pal.border, '--sw-fg': pal.fg, '--sw-muted': pal.muted, '--sw-accent': pal.accent };
      for (const k of Object.keys(want)) if (style.getPropertyValue(k) !== want[k]) style.setProperty(k, want[k]);
      setText(sw.name, T()[`theme_${id}`] || Themes.nameOf(sw.theme, lang()));
      sw.btn.setAttribute('aria-checked', id === settings.theme ? 'true' : 'false');
      sw.btn.setAttribute('tabindex', id === settings.theme ? '0' : '-1');             // one stop for the Tab key; the arrows do the rest
    }
  }

  /* ───────────────────────────── my themes: import, export and the editor ───────────────────────────── */

  /*
   * The settings sheet has a second face, the "studio". While it is open it replaces the settings and shows one of three
   * views: "import" (paste a theme code or choose a file), "export" (the chosen theme as a code to copy or to save as a
   * file) and "edit" (colours, corners, shadow, pattern, scene and entrance, with a live preview). Whatever a person
   * brings in or makes goes through Themes.validate(), the same checker as every other theme, and a theme that is hard
   * to read cannot be saved. `studio` is the state (null while closed); the elements are in ui.st.
   */

  const DEF_PATTERN = { type: 'dots', color: 'muted', opacity: 0.14, scale: 1 };        // what validate() assumes for a pattern given with a type only
  const DEF_SCENE = { type: 'hourglass', color: 'accent', speed: 1 };
  // the two colours that each line of the readability list is about (the texts are the names of the colours)
  const READ_PAIRS = {
    text: ['c_fg', 'c_bg'], muted: ['c_muted', 'c_bg'], icon: ['c_fg', 'c_soft'], label: ['c_accentFg', 'c_accent'],
    accent: ['c_accent', 'c_bg'], patText: ['c_fg', 'edPattern'], patMuted: ['c_muted', 'edPattern'],
  };
  const FILE_BYTES_MAX = 64 * 1024;          // a file bigger than this is not read at all (a theme code is about 1 KB)
  let themeMsgTimer = 0;

  function fieldDefs() {
    const names = (prefix) => (v) => `${prefix}${v}`;
    return [
      { key: 'mode', label: 'edMode', values: Themes.MODES, text: names('o_') },
      { key: 'radius', label: 'edCorners', values: Themes.RADII, text: names('r_') },
      { key: 'shadow', label: 'edShadow', values: Themes.SHADOWS, text: names('s_') },
      { key: 'pattern', label: 'edPattern', values: ['none', ...Themes.PATTERNS], text: names('p_') },
      { key: 'scene', label: 'edScene', values: ['none', ...Themes.SCENES], text: names('sc_') },
      { key: 'enter', label: 'edMotion', values: Themes.ENTERS, text: names('m_') },
    ];
  }

  const fieldGet = (d, key) => (key === 'pattern' || key === 'scene' ? (d[key] ? d[key].type : 'none') : d[key]);

  function buildStudio() {
    const btn = (id, cls) => h('button', { type: 'button', id, class: cls ? `xod-tbtn ${cls}` : 'xod-tbtn' });
    const title = h('div', { class: 'xod-st-title', tabindex: '-1', role: 'heading', 'aria-level': '2' });

    // the code: import and export
    const codeHint = h('div', { class: 'xod-st-hint' });
    const codeArea = h('textarea', { id: 'xod-code', rows: '8', spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off' });
    const codeMsg = h('div', { id: 'xod-code-msg', class: 'xod-msg', role: 'status' });
    const fileIn = h('input', { type: 'file', id: 'xod-code-file', accept: '.json,application/json,text/plain', hidden: '' });
    const bPick = btn('xod-code-pick');
    const bAdd = btn('xod-code-add', 'xod-primary');
    const bCopy = btn('xod-code-copy', 'xod-primary');
    const bSave = btn('xod-code-save');
    const bBack = btn('xod-code-back');
    const codeView = h('div', { id: 'xod-code-view' }, codeHint, codeArea, codeMsg,
      h('div', { class: 'xod-toolbar' }, bPick, bAdd, bCopy, bSave, bBack), fileIn);
    bPick.addEventListener('click', () => fileIn.click());
    fileIn.addEventListener('change', onFilePicked);
    bAdd.addEventListener('click', doImport);
    bCopy.addEventListener('click', doCopyCode);
    bSave.addEventListener('click', doSaveFile);
    bBack.addEventListener('click', closeStudio);
    codeArea.addEventListener('input', () => { if (studio && studio.msg) { studio.msg = ''; renderCode(); } });

    // the editor: a preview that looks like the "batch finished" panel, then the fields
    const prevTitle = h('div', { class: 'xod-title' });
    const prevHint = h('div', { class: 'xod-hint' });
    const prevBtn = h('div', { class: 'xod-pbtn' });
    const prev = h('div', { id: 'xod-prev', class: 'xod-on' }, prevTitle, prevHint, prevBtn);
    const wrap = h('div', { id: 'xod-prev-wrap', 'aria-hidden': 'true' }, prev);
    prevBtn.addEventListener('pointerenter', () => prev.classList.add('xod-hot'));
    prevBtn.addEventListener('pointerleave', () => prev.classList.remove('xod-hot'));

    const nameLabel = h('label', { class: 'xod-label', for: 'xod-ed-name' });
    const nameIn = h('input', { type: 'text', id: 'xod-ed-name', maxlength: String(Themes.NAME_MAX), autocomplete: 'off', spellcheck: 'false' });
    nameIn.addEventListener('input', () => {
      if (!studio || !studio.draft) return;
      const clean = Themes.cleanName(nameIn.value);
      if (clean !== nameIn.value) nameIn.value = clean;
      touch();
      studio.draft.name = clean;
      renderEditor();
    });
    const nameRow = h('div', { class: 'xod-frow' }, nameLabel, nameIn);

    const fields = fieldDefs().map((def) => {
      const id = `xod-ed-${def.key}`;
      const label = h('label', { class: 'xod-label', for: id });
      const select = h('select', { id, class: 'xod-sel' }, ...def.values.map((v) => h('option', { value: v })));
      select.addEventListener('change', () => setField(def.key, select.value));
      return { def, label, select, row: h('div', { class: 'xod-frow' }, label, select) };
    });

    // which of the two palettes is being edited (only a theme that follows X has both on show)
    const shadeBtns = ['light', 'dark'].map((s) => {
      const b = h('button', { type: 'button', class: 'xod-seg', 'data-shade': s });
      b.addEventListener('click', () => { if (!studio || !studio.draft) return; touch(); studio.shade = s; renderEditor(); });
      return b;
    });
    const shadeBox = h('div', { class: 'xod-seg-box', role: 'group' }, ...shadeBtns);

    const colors = Themes.COLOR_KEYS.map((k) => {
      const label = h('label', { class: 'xod-label', for: `xod-c-${k}` });
      const pick = h('input', { type: 'color', id: `xod-c-${k}` });
      const hex = h('input', { type: 'text', class: 'xod-hex', 'data-color': k, maxlength: '7', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false' });
      pick.addEventListener('input', () => setColor(k, pick.value));
      hex.addEventListener('input', () => {
        const t = hex.value.trim();
        const c = Themes.parseColor(t.charAt(0) === '#' ? t : `#${t}`);
        if (!c) { hex.setAttribute('aria-invalid', 'true'); return; }          // half typed: the colour in use stays until it is a colour
        hex.removeAttribute('aria-invalid');
        setColor(k, Themes.toHex(c));
      });
      hex.addEventListener('blur', () => { hex.removeAttribute('aria-invalid'); if (studio && studio.draft) renderEditor(); });   // back to the colour in use
      return { k, label, pick, hex, row: h('div', { class: 'xod-crow' }, label, pick, hex) };
    });

    const readTitle = h('div', { class: 'xod-label' });
    const readList = h('ul', { class: 'xod-read' });
    const readBox = h('div', { class: 'xod-sub', id: 'xod-ed-read' }, readTitle, readList);

    const editMsg = h('div', { id: 'xod-ed-msg', class: 'xod-msg', role: 'status' });
    const bSaveTheme = btn('xod-ed-save', 'xod-primary');
    const bSaveCopy = btn('xod-ed-copy');
    const bDelete = btn('xod-ed-delete', 'xod-danger');
    const bCancel = btn('xod-ed-cancel');
    bSaveTheme.addEventListener('click', () => saveDraft(false));
    bSaveCopy.addEventListener('click', () => saveDraft(true));
    bDelete.addEventListener('click', deleteTheme);
    bCancel.addEventListener('click', closeStudio);
    const bar = h('div', { class: 'xod-st-bar' }, editMsg, bSaveTheme, bSaveCopy, bDelete, bCancel);

    const editView = h('div', { id: 'xod-edit-view' }, wrap, nameRow, fields[0].row, shadeBox, ...colors.map((c) => c.row), readBox,
      ...fields.slice(1).map((f) => f.row), bar);
    const box = h('div', { id: 'xod-studio', role: 'group', hidden: '' }, title, codeView, editView);

    const parts = {
      box, title, codeView, editView, codeHint, codeArea, codeMsg, fileIn, bPick, bAdd, bCopy, bSave, bBack,
      wrap, prev, prevTitle, prevHint, prevBtn, nameLabel, nameIn, fields, shadeBox, shadeBtns, colors, readTitle, readList,
      bar, editMsg, bSaveTheme, bSaveCopy, bDelete, bCancel,
      deco: null, decoKey: '', scene: null, sceneKey: '',                       // what is drawn in the preview
    };
    prev.addEventListener('pointermove', (ev) => { if (parts.scene && parts.scene.pointer) parts.scene.pointer(ev.clientX, ev.clientY); });
    box.addEventListener('focusin', syncSticky);
    return parts;
  }

  /* ----- opening and closing ----- */

  function openStudio(view, opener) {
    if (!ui || !ui.st || !Themes) return;
    const base = themeById(settings.theme) || Themes.get(Themes.DEFAULT_ID);
    const s = { view, opener, msg: '', bad: false, busy: false, armed: false, armTimer: 0, memo: {}, editId: null, draft: null, shade: 'light', theme: null };
    if (view === 'edit') {
      const d = Themes.draftOf(base, lang());
      if (custom.some((t) => t.id === base.id)) s.editId = base.id;           // one of the person's own: it is changed in place
      else {                                                                  // one that ships with the extension: a new theme that starts as its copy
        const names = allThemes().map((t) => Themes.nameOf(t, lang()));
        d.id = null;
        d.name = Themes.copyName(d.name, names);
        d.nameMap = null;
        d.author = undefined;
        d.license = undefined;
      }
      s.draft = d;
      s.shade = d.mode === 'dark' ? 'dark' : d.mode === 'light' ? 'light' : (xDark ? 'dark' : 'light');
    } else if (view === 'export') {
      s.theme = base;
      ui.st.codeArea.value = Themes.exportCode(base);
    } else {
      ui.st.codeArea.value = '';
    }
    studio = s;
    renderStudio();
    ui.sheet.scrollTop = 0;
    try { ui.st.title.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
    if (view === 'edit') playPreviewEnter();
  }

  function closeStudio() {
    if (!studio) return;
    const back = studio.opener;
    clearTimeout(studio.armTimer);
    studio = null;
    previewDeco(null);                       // nothing keeps moving behind the closed sheet
    previewScene(null);
    renderStudio();
    ui.sheet.scrollTop = 0;
    try { if (back) back.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
  }

  // the person changed something: what was said about the last attempt no longer holds
  function touch() {
    if (!studio) return;
    studio.msg = '';
    if (studio.armed) { studio.armed = false; clearTimeout(studio.armTimer); }
  }

  function flashThemeMsg(text) {
    if (!ui) return;
    setText(ui.themeMsg, text);
    clearTimeout(themeMsgTimer);
    themeMsgTimer = setTimeout(() => { if (ui) setText(ui.themeMsg, ''); }, 5000);
  }

  /* ----- the code: import and export ----- */

  function doImport() {
    const s = studio;
    if (!s || s.view !== 'import' || s.busy) return;
    const tx = T();
    const say = (text) => { s.msg = text; s.bad = true; renderCode(); };
    const r = Themes.parseCode(ui.st.codeArea.value, custom.map((t) => t.id));
    if (!r.ok) {
      if (r.reason === 'empty') say(tx.codeEmpty);
      else if (r.reason === 'large') say(tx.codeBig);
      else if (r.reason === 'json') say(tx.codeJson);
      else say(`${tx.codeBad} ${r.errors.slice(0, 3).join('; ')}`);
      return;
    }
    if (custom.length >= Themes.MAX_CUSTOM) { say(tx.codeFull.replace('{n}', String(Themes.MAX_CUSTOM))); return; }
    s.busy = true;
    saveAll({ custom: custom.concat(r.theme), settings: { ...settings, theme: r.theme.id } }, (ok) => {
      s.busy = false;
      if (!ok) { if (studio === s) say(T().storeFail); return; }
      if (studio === s) closeStudio();
      flashThemeMsg(T().codeAdded);
    });
  }

  // a file chosen: it is read as text into the box and goes through the same checks as pasted text
  function onFilePicked() {
    const s = studio;
    const e = ui.st;
    const f = e.fileIn.files && e.fileIn.files[0];
    e.fileIn.value = '';                     // so the same file can be chosen again
    if (!s || s.view !== 'import' || !f) return;
    const say = (text) => { if (studio === s) { s.msg = text; s.bad = true; renderCode(); } };
    if (f.size > FILE_BYTES_MAX) { say(T().codeBig); return; }
    const reading = typeof f.text === 'function' ? f.text() : Promise.reject(new Error('no File.text'));
    reading.then((text) => {
      if (studio !== s) return;
      e.codeArea.value = String(text).slice(0, Themes.CODE_MAX + 1);
      doImport();
    }, () => say(T().codeJson));
  }

  // copies text to the clipboard; where that is refused the selection of `node` is copied instead
  async function copyText(text, node) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (e) {
      try {
        if (typeof node.select === 'function') { node.focus(); node.select(); return document.execCommand('copy'); }
        const range = document.createRange();
        range.selectNodeContents(node);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        return document.execCommand('copy');
      } catch (e2) { return false; }
    }
  }

  async function doCopyCode() {
    const e = ui.st;
    if (!(await copyText(e.codeArea.value, e.codeArea))) return;
    e.bCopy.dataset.flash = '1';
    setText(e.bCopy, T().copied);
    setTimeout(() => { delete e.bCopy.dataset.flash; setText(e.bCopy, T().copy); }, 1500);
  }

  function doSaveFile() {
    const s = studio;
    if (!s || s.view !== 'export' || !s.theme) return;
    try {
      const url = URL.createObjectURL(new Blob([ui.st.codeArea.value], { type: 'application/json' }));
      const a = h('a', { href: url, download: `${s.theme.id}.json` });
      ui.root.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (e) { log('saving the file failed', e); }
  }

  /* ----- the editor: changing the working copy ----- */

  function setField(key, value) {
    const s = studio;
    if (!s || !s.draft) return;
    touch();
    const d = s.draft;
    if (key === 'pattern' || key === 'scene') {
      if (d[key]) s.memo[key] = d[key];                                     // switched off and on again: its settings come back
      d[key] = value === 'none' ? null : { ...(s.memo[key] || (key === 'pattern' ? DEF_PATTERN : DEF_SCENE)), type: value };
    } else {
      d[key] = value;
      if (key === 'mode' && value !== 'auto') s.shade = value;              // a theme with one palette shows that one
    }
    if (key === 'enter') playPreviewEnter();
    renderEditor();
  }

  function setColor(k, value) {
    const s = studio;
    if (!s || !s.draft) return;
    touch();
    s.draft[s.shade] = { ...s.draft[s.shade], [k]: value };
    renderEditor();
  }

  function saveDraft(asNew) {
    const s = studio;
    if (!s || s.view !== 'edit' || s.busy) return;
    const own = !asNew && !!s.editId && custom.some((t) => t.id === s.editId);
    if (!own && custom.length >= Themes.MAX_CUSTOM) { s.msg = T().codeFull.replace('{n}', String(Themes.MAX_CUSTOM)); renderEditor(); return; }
    let d = s.draft;
    const names = allThemes().map((t) => Themes.nameOf(t, lang()));
    if (asNew && names.includes(d.name)) d = { ...d, name: Themes.copyName(d.name, names), nameMap: null };      // two themes with one name are hard to tell apart
    const id = own ? s.editId : Themes.uniqueId(Themes.slug(d.name), new Set([...Themes.ids(), ...custom.map((t) => t.id)]));
    const r = Themes.validate({ ...Themes.themeOf(d), id });
    if (!r.ok) { renderEditor(); return; }                                  // (the button is off while the theme is not good enough)
    const list = own ? custom.map((t) => (t.id === id ? r.theme : t)) : custom.concat(r.theme);
    s.busy = true;
    renderEditor();
    saveAll({ custom: list, settings: { ...settings, theme: id } }, (ok) => {
      s.busy = false;
      if (studio !== s) return;
      if (ok) closeStudio();
      else { s.msg = T().storeFail; renderEditor(); }
    });
  }

  // two presses: the first one only asks
  function deleteTheme() {
    const s = studio;
    if (!s || s.view !== 'edit' || !s.editId || s.busy) return;
    if (!s.armed) {
      s.armed = true;
      s.armTimer = setTimeout(() => { if (studio === s && s.armed) { s.armed = false; renderEditor(); } }, 4000);
      renderEditor();
      return;
    }
    clearTimeout(s.armTimer);
    const gone = s.editId;
    s.busy = true;
    saveAll({ custom: custom.filter((t) => t.id !== gone), settings: { ...settings, theme: settings.theme === gone ? DEFAULTS.theme : settings.theme } }, (ok) => {
      s.busy = false;
      if (studio !== s) return;
      if (ok) closeStudio();
      else { s.armed = false; s.msg = T().storeFail; renderEditor(); }
    });
  }

  /* ----- drawing the studio ----- */

  function renderStudio() {
    if (!ui || !ui.st) return;
    const s = studio;
    const e = ui.st;
    e.box.hidden = !s;
    for (const row of ui.mainRows) row.hidden = !!s;
    ui.sheet.classList.toggle('xod-st-edit', !!s && s.view === 'edit');        // see the rules of the sticky bar in the style sheet
    if (!s) { syncSticky(); return; }
    const tx = T();
    const heading = tx[{ import: 'thImport', export: 'thExport', edit: 'thCustomize' }[s.view]];
    setText(e.title, heading);
    e.box.setAttribute('aria-label', heading);
    e.codeView.hidden = s.view === 'edit';
    e.editView.hidden = s.view !== 'edit';
    if (s.view === 'edit') renderEditor(); else renderCode();
  }

  function renderCode() {
    const s = studio;
    if (!ui || !ui.st || !s || s.view === 'edit') return;
    const e = ui.st;
    const tx = T();
    const imp = s.view === 'import';
    e.codeHint.hidden = !imp;
    setText(e.codeHint, imp ? tx.codeHint : '');
    e.codeArea.readOnly = !imp;
    e.codeArea.setAttribute('aria-label', tx[imp ? 'thImport' : 'thExport']);
    for (const b of [e.bPick, e.bAdd]) b.hidden = !imp;
    for (const b of [e.bCopy, e.bSave]) b.hidden = imp;
    setText(e.bPick, tx.codePick);
    setText(e.bAdd, tx.codeAdd);
    if (!e.bCopy.dataset.flash) setText(e.bCopy, tx.copy);
    setText(e.bSave, tx.codeSave);
    setText(e.bBack, imp ? tx.edCancel : tx.close);
    setText(e.codeMsg, s.msg);
    e.codeMsg.classList.toggle('xod-bad', !!s.msg && s.bad);
  }

  function renderEditor() {
    const s = studio;
    if (!ui || !ui.st || !s || s.view !== 'edit' || !s.draft) return;
    const e = ui.st;
    const d = s.draft;
    const tx = T();
    setText(e.nameLabel, tx.edName);
    if (document.activeElement !== e.nameIn && e.nameIn.value !== d.name) e.nameIn.value = d.name;
    e.nameIn.setAttribute('aria-invalid', d.name.trim() ? 'false' : 'true');
    for (const f of e.fields) {
      setText(f.label, tx[f.def.label]);
      for (const o of f.select.options) setText(o, tx[f.def.text(o.value)]);
      const v = fieldGet(d, f.def.key);
      if (f.select.value !== v) f.select.value = v;
    }
    e.shadeBox.hidden = d.mode !== 'auto';
    e.shadeBox.setAttribute('aria-label', `${tx.o_light} / ${tx.o_dark}`);
    for (const b of e.shadeBtns) {
      setText(b, tx[`o_${b.dataset.shade}`]);
      b.setAttribute('aria-pressed', b.dataset.shade === s.shade ? 'true' : 'false');
    }
    const pal = d[s.shade];
    for (const c of e.colors) {
      const name = tx[`c_${c.k}`];
      setText(c.label, name);
      c.hex.setAttribute('aria-label', `${name} #rrggbb`);
      if (c.pick.value !== pal[c.k]) c.pick.value = pal[c.k];
      if (document.activeElement !== c.hex && c.hex.value !== pal[c.k]) { c.hex.value = pal[c.k]; c.hex.removeAttribute('aria-invalid'); }
    }
    const bad = renderRead();
    renderPreview();
    renderBar(bad);
    syncSticky();
  }

  // The sticky preview and the sticky bar must never cover the field that has the focus: the browser is told how much of
  // the sheet they hide, so it scrolls a field that gets the focus out from under them.
  function syncSticky() {
    if (!ui || !ui.st) return;
    const e = ui.st;
    const set = (prop, px) => { if (px > 0) ui.sheet.style.setProperty(prop, `${Math.ceil(px)}px`); else ui.sheet.style.removeProperty(prop); };
    if (!studio || studio.view !== 'edit') { set('scroll-padding-top', 0); set('scroll-padding-bottom', 0); return; }
    let stuck = false;
    try { stuck = getComputedStyle(e.wrap).position === 'sticky'; } catch (err) { /* ignore */ }
    set('scroll-padding-top', stuck ? e.wrap.offsetHeight + 8 : 0);
    set('scroll-padding-bottom', e.bar.offsetHeight + 8);
  }

  // the readability list shows only what is wrong: a line marked ✕ stops the theme from being saved, one marked ! is advice
  function renderRead() {
    const s = studio;
    const d = s.draft;
    const e = ui.st;
    const tx = T();
    const rows = [];
    let bad = false;
    for (const sh of (d.mode === 'auto' ? ['light', 'dark'] : [d.mode])) {
      for (const r of Themes.readability(d[sh], d.pattern)) {
        if (r.level === 'ok') continue;
        if (r.level === 'bad') bad = true;
        const pair = (READ_PAIRS[r.id] || []).map((k) => tx[k]).join(' · ');
        const shown = (Math.floor(r.ratio * 10) / 10).toFixed(1);               // rounded down: "4.5 / 4.5" would never be a reason to refuse
        rows.push(h('li', { class: r.level === 'bad' ? 'xod-bad-row' : 'xod-warn-row' },
          `${r.level === 'bad' ? '✕' : '!'} ${d.mode === 'auto' ? `${tx[`o_${sh}`]} · ` : ''}${pair} `,
          h('span', { class: 'xod-num' }, `${shown} / ${r.level === 'bad' ? r.min : r.soft}`)));
      }
    }
    setText(e.readTitle, `${tx.edRead}${rows.length ? '' : ' ✓'}`);
    e.readList.replaceChildren(...rows);
    return bad;
  }

  function renderBar(readBad) {
    const s = studio;
    const e = ui.st;
    const tx = T();
    const good = Themes.validate(Themes.themeOf(s.draft)).ok;
    const own = !!s.editId && custom.some((t) => t.id === s.editId);
    const full = custom.length >= Themes.MAX_CUSTOM;
    e.bSaveTheme.disabled = !good || (full && !own) || s.busy;
    e.bSaveCopy.hidden = !own;
    e.bSaveCopy.disabled = !good || full || s.busy;
    e.bDelete.hidden = !own;
    e.bDelete.disabled = s.busy;
    e.bDelete.dataset.armed = s.armed ? '1' : '0';
    setText(e.bSaveTheme, tx.edSave);
    setText(e.bSaveCopy, tx.edSaveCopy);
    setText(e.bDelete, s.armed ? tx.edDeleteSure : tx.edDelete);
    setText(e.bCancel, tx.edCancel);
    let msg = s.msg;
    if (!msg && readBad) msg = tx.edReadBad;
    if (!msg && full && !own) msg = tx.codeFull.replace('{n}', String(Themes.MAX_CUSTOM));
    setText(e.editMsg, msg);
    e.editMsg.classList.toggle('xod-bad', !!msg);
  }

  /* ----- the preview: the "batch finished" panel as the working copy would paint it ----- */

  function renderPreview() {
    const s = studio;
    const e = ui.st;
    const tx = T();
    setText(e.prevTitle, tx.gateTitle);
    setText(e.prevHint, tx.gateHint);
    setText(e.prevBtn, tx.more);
    let r = null;
    try { r = Themes.resolve(Themes.themeOf(s.draft), s.shade === 'dark'); } catch (err) { log('preview error', err); }
    paintVars(e.prev.style, r ? r.vars : {});
    previewDeco(r && r.pattern);
    previewScene(r && r.scene);
  }

  function previewDeco(pattern) {
    const e = ui.st;
    const key = pattern ? JSON.stringify(pattern) : '';
    if (key === e.decoKey) return;
    e.decoKey = key;
    if (e.deco) { e.deco.remove(); e.deco = null; }
    const drawn = pattern && Scenes ? Scenes.pattern(pattern) : null;
    if (!drawn) return;
    e.deco = h('div', { class: 'xod-deco', 'aria-hidden': 'true' }, drawn);
    e.prev.insertBefore(e.deco, e.prev.firstChild);
  }

  function previewScene(def) {
    const e = ui.st;
    const key = def ? JSON.stringify(def) : '';
    if (key === e.sceneKey) return;
    e.sceneKey = key;
    if (e.scene) { e.scene.el.remove(); e.scene = null; }
    const built = def && Scenes ? Scenes.scene(def) : null;
    if (built) {
      e.scene = built;
      if (built.place === 'top') e.prev.insertBefore(built.el, e.prevTitle); else e.prev.append(built.el);
    }
    e.wrap.classList.toggle('xod-has-peek', !!(built && built.place === 'peek'));      // a creature that looks over the top edge needs room there
  }

  // the preview appears the way the panel will (nothing moves when the system asks for less motion)
  function playPreviewEnter() {
    const s = studio;
    const e = ui && ui.st;
    if (!e || !s || !s.draft || !Themes || s.draft.enter === 'none' || typeof e.prev.animate !== 'function' || reducedMotion()) return;
    const frames = Themes.enterFrames(s.draft.enter, true);
    if (!frames.length) return;
    try { e.prev.animate(frames, { duration: 420, easing: 'cubic-bezier(0.2, 0.8, 0.3, 1)' }); } catch (err) { /* only decoration */ }
  }

  /* ───────────────────────────── diagnostics ───────────────────────────── */

  function fmtEvent(e) {
    if (!e || typeof e !== 'object') return '?';
    const t = `+${((Number(e.t) || 0) / 1000).toFixed(1)}s`;
    switch (e.k) {
      case 'req': return `${t} ${e.op} ${e.m} cursor=${e.c || '-'} ctx=${e.x || '-'} -> ${e.d}`;
      case 'hold': return `${t} HOLD #${e.id} ${e.op} ${e.c} (${e.why})`;
      case 'release': return `${t} RELEASE #${e.id} (${e.why}) after ${Math.round((e.waited || 0) / 1000)}s`;
      case 'done': return `${t} DONE #${e.id} ok=${e.ok} status=${e.status} ${e.ms}ms${e.why ? ` (${e.why})` : ''}`;
      case 'drop': return `${t} DROP #${e.id} (${e.why})`;
      case 'ui-gone': return `${t} INTERFACE GONE: no answer for ${Math.round((e.silent || 0) / 1000)}s, ${e.held} parked request(s) let through`;
      case 'ui-back': return `${t} interface is back`;
      case 'cursors': return `${t} cursors: +${e.n} (bottom=${e.b} top=${e.t})`;
      case 'error': return `${t} ERROR ${e.where}: ${e.msg}`;
      case 'start': return `${t} hook started v${e.v}${e.via ? ` via ${e.via}` : ''}`;
      default: return `${t} ${e.k}`;
    }
  }

  // What the page looks like to this extension: counts only, never any content. It shows why something is not found.
  function domProbe() {
    const count = (sel) => { try { return document.querySelectorAll(sel).length; } catch (e) { return '?'; } };
    let strips = '?';
    try {
      strips = Array.from(document.querySelectorAll('[role="tablist"]')).map((l) => {
        const tabs = Array.from(l.querySelectorAll('[role="tab"]'));
        const i = tabs.findIndex((t) => t.getAttribute('aria-selected') === 'true');
        return `${tabs.length}${i >= 0 ? `/sel${i}` : ''}`;
      }).join(' ') || 'none';
    } catch (e) { /* keep "?" */ }
    return `page structure: main=${count('main[role="main"]')}/${count('main')} primaryColumn=${count('[data-testid="primaryColumn"]')} tablists=[${strips}] posts=${count('[data-testid="cellInnerDiv"]')} scroller=${scroller ? 'inner' : 'window'} viewport=${window.innerWidth}x${window.innerHeight} touch=${navigator.maxTouchPoints || 0}`;
  }

  function diagText() {
    try {
      return buildDiag();
    } catch (err) {                  // e.g. a forged or damaged log message: the diagnostics must never break the interface
      return `OnDemand for X ${VERSION}\n(the diagnostics could not be put together)\nUA: ${navigator.userAgent}`;
    }
  }

  function buildDiag() {
    const L = hook.log;
    const s = (L && L.stats) || hook.stats || {};
    const lines = [];
    lines.push(`OnDemand for X ${VERSION}`);
    lines.push(`page: ${isHome() ? "/home" : "(not the home page)"}   enabled: ${settings.enabled}   lang: ${lang()}   theme: ${!Themes || Themes.get(settings.theme) ? settings.theme : 'custom'}${themeError ? ` (painting failed: ${themeError})` : ''}`);
    lines.push(`hook: ${hook.ready ? `ready${L ? ` (v${L.v})` : ''}${hook.via ? ` via ${hook.via}` : ''}` : hook.failed ? 'FAILED to load into the page' : 'not answering'}   injected: ${hook.injected}${failOpen ? '   FAIL-OPEN: the interface could not attach, pages flow freely' : ''}${L && L.gone ? '   INTERFACE-GONE: the hook heard nothing from the interface and lets pages flow' : ''}`);
    lines.push(`requests seen=${s.seen || 0} passed=${s.passed || 0} held=${s.held || 0} released=${s.released || 0} dropped=${s.dropped || 0} failed=${s.failed || 0} unparsed=${s.unparsed || 0} before-hook=${s.late || 0}`);
    if (L) {
      const c = L.cursors || {};
      lines.push(`cursors known: bottom=${c.b} top=${c.t} other=${c.o}`);
    }
    const held = Array.isArray(L && L.held) ? L.held : hook.held;
    lines.push(`waiting now: ${held.length ? held.map((e) => `${e.op} ${e.cursor} ${Math.round((e.age || 0) / 1000)}s`).join(', ') : 'none'}`);
    lines.push(`timeline on screen: ${activeOp() || 'unknown'}`);
    lines.push(domProbe());
    if (L && Array.isArray(L.ops) && L.ops.length) lines.push(`graphql operations seen: ${L.ops.map(([k, v]) => `${k}×${v}`).join(', ')}`);
    lines.push('--- log ---');
    if (L && Array.isArray(L.events)) for (const e of L.events.slice(-40)) lines.push(fmtEvent(e));
    else lines.push('(open this screen again to load the log)');
    lines.push('---');
    lines.push(`UA: ${navigator.userAgent}`);
    return lines.join('\n');
  }

  function renderDiag() {
    if (!ui || !ui.diagBox.open) return;
    setText(ui.diagPre, diagText());
  }

  async function copyDiag() {
    if (!ui) return;
    const ok = await copyText(ui.diagPre.textContent || diagText(), ui.diagPre);
    if (ok) {
      ui.diagCopy.dataset.flash = '1';
      setText(ui.diagCopy, T().copied);
      setTimeout(() => { delete ui.diagCopy.dataset.flash; setText(ui.diagCopy, T().copy); }, 1500);
    }
  }

  /* ───────────────────────────── the update loop ───────────────────────────── */

  function scheduleTick(delay) {
    if (tickTimer) return;
    tickTimer = setTimeout(doTick, delay === undefined ? SCROLL_THROTTLE_MS : delay);
  }

  function doTick() {
    tickTimer = 0;
    tickCount++;
    try { tick(); } catch (err) { log('tick error', err); }
  }

  function leaveHome() {
    homeSince = 0;
    setPanel(false);
    setSpacer(false);
    showUI(false);
  }

  // The interface attaches to X's main column. If that is missing for a while on /home (X changed its markup) while a
  // page is parked, nobody could ever press the button, so the hook is told to let everything through instead.
  function watchMissingMain() {
    const now = Date.now();
    if (!mainMissingSince) {
      mainMissingSince = now;
      setTimeout(scheduleTick, MAIN_MISSING_MS + 60);
      return;
    }
    if (!failOpen && now - mainMissingSince >= MAIN_MISSING_MS && hook.held.length) {
      failOpen = true;
      sendConfig();
    }
  }

  function resetMissingMain() {
    mainMissingSince = 0;
    if (failOpen) { failOpen = false; sendConfig(); }
  }

  function tick() {
    const home = isHome();
    const main = home ? findMain() : null;
    if (!main) {
      if (home) watchMissingMain(); else resetMissingMain();
      leaveHome();
      return;
    }
    resetMissingMain();
    if (!homeSince) {
      homeSince = Date.now();
      setTimeout(scheduleTick, SILENT_AFTER_MS + 60);       // re-draw the chip when "nothing intercepted" becomes true
    }

    ensureUI();
    lastModal = modalOpen();
    showUI(!lastModal);                 // stay out of the way of X's own dialogs and image viewer
    positionUI(main);
    detectTheme();
    pickScroller(main);
    updatePanel(main);
    renderPanel();
    renderChip();
    renderDiag();
  }

  // Polling is only for what no event announces: X mounting its page after a route change,
  // the UI being hidden/removed, and the hook not having answered yet.
  function needsPoll() {
    if (!isHome()) return false;
    return !ui || !ui.root.isConnected || !hook.ready || ui.root.style.display === 'none';
  }

  function routePoll() {
    if (document.hidden) return;                // a background tab has nothing to look after (visibilitychange calls this again)
    if (location.pathname !== lastRoute) {
      lastRoute = location.pathname;
      pressed = false;
      scheduleTick();
      return;
    }
    if (isHome() && modalOpen() !== lastModal) { scheduleTick(); return; }
    if (needsPoll()) scheduleTick();
  }

  function onScroll(e) {
    if (!panelOn && !waitingCount() && !hook.inflight) return;
    const tgt = e.target;
    if (scroller ? tgt !== scroller : (tgt !== document && tgt !== window)) return;
    scheduleTick();
  }

  /* ───────────────────────────── start-up ───────────────────────────── */

  function boot() {
    if (booted) return;
    booted = true;

    window.addEventListener('scroll', onScroll, { capture: true, passive: true });
    window.addEventListener('resize', () => scheduleTick(), { passive: true });
    window.addEventListener('popstate', routePoll);
    document.addEventListener('visibilitychange', routePoll);
    try {
      if (window.navigation && window.navigation.addEventListener) {
        window.navigation.addEventListener('navigatesuccess', routePoll);
      }
    } catch (e) { /* optional */ }
    setInterval(routePoll, ROUTE_POLL_MS);
    document.addEventListener('DOMContentLoaded', () => scheduleTick(), { once: true });

    // settings or themes changed in another tab (the themes are taken first: the chosen theme may be one of them)
    try {
      if (hasExtStorage() && chrome.storage.onChanged) {
        chrome.storage.onChanged.addListener((changes, area) => {
          if (area !== 'local' || !(changes[STORAGE_KEY] || changes[THEMES_KEY])) return;
          if (changes[THEMES_KEY]) custom = readCustom(changes[THEMES_KEY].newValue);
          applySettings(sanitize(changes[STORAGE_KEY] ? changes[STORAGE_KEY].newValue : settings), false);
        });
      }
    } catch (e) { /* optional */ }
    window.addEventListener('storage', (e) => {
      if ((e.key !== STORAGE_KEY && e.key !== THEMES_KEY) || hasExtStorage()) return;
      try {
        const value = JSON.parse(e.newValue || 'null');
        if (e.key === THEMES_KEY) { custom = readCustom(value); applySettings(sanitize(settings), false); }
        else applySettings(sanitize(value), false);
      } catch (err) { /* ignore */ }
    });

    sayHello();
    sendConfig();
    scheduleTick(0);
    setTimeout(scheduleTick, HOOK_GRACE_MS + 60);
  }

  window.addEventListener('message', onMessage, false);
  toHook({ type: 'hello' });                    // the page-world hook (a manifest content script) may be there already
  setTimeout(() => {                            // no answer: ask once more, then add the same file as a <script> tag
    if (hook.ready) return;
    toHook({ type: 'hello' });
    setTimeout(() => { if (!hook.ready) injectHook(); }, 100);
  }, HOOK_FALLBACK_MS);

  loadSettings((s) => {
    if (booted) { applySettings(s, false); return; }
    settings = s;
    renderUI();                                  // the hook may have spoken first and the interface been built from the defaults: show what was saved
    boot();
  });
  // if storage never answers, run with the defaults
  setTimeout(boot, 1500);

  /* TEST-HOOKS-START */
  if (window.__XOD_TEST__) {
    if (window.__XOD_TEST__.graceMs) HOOK_GRACE_MS = window.__XOD_TEST__.graceMs;
    if (window.__XOD_TEST__.silentMs) SILENT_AFTER_MS = window.__XOD_TEST__.silentMs;
    if (window.__XOD_TEST__.mainMissingMs) MAIN_MISSING_MS = window.__XOD_TEST__.mainMissingMs;
    window.__xod = {
      state: () => ({
        ready: hook.ready,
        failed: hook.failed,
        via: hook.via,
        injected: hook.injected,
        failOpen,
        held: hook.held.map((e) => ({ ...e })),
        inflight: hook.inflight,
        stats: hook.stats ? { ...hook.stats } : null,
        panelOn,
        pressed,
        chip: chipState(),
        activeOp: activeOp(),
        scrollerIsInner: !!scroller,
        settings: { ...settings },
      }),
      tick: () => doTick(),
      ticks: () => tickCount,
      kill: () => window.removeEventListener('message', onMessage, false),     // as if the extension had been disabled: no answer to the hook any more
      lang: () => lang(),
      theme: () => ({ id: settings.theme, key: themeKey, xDark, deco: decoKey, scene: sceneKey, enter: enterKind, pointer: pointerOn }),
      custom: () => custom.map((t) => ({ id: t.id, name: Themes.nameOf(t, lang()), mode: t.mode })),
      studio: () => (studio ? { view: studio.view, editId: studio.editId, shade: studio.shade, draft: studio.draft ? JSON.parse(JSON.stringify(studio.draft)) : null } : null),
      matchLang: (tag) => matchLang(tag),
      texts: () => ({ ...T() }),
      // shows the chip as it looks in one state (until the next update), to measure every status text
      previewChip: (state) => { if (ui) { ui.chip.dataset.state = state; setText(ui.status, T()[`st_${state}`]); } },
      set: (patch) => applySettings(sanitize({ ...settings, ...patch }), true),
      release: () => releaseNow(),
      diag: () => diagText(),
      log: () => hook.log,
    };
  }
  /* TEST-HOOKS-END */
})();
