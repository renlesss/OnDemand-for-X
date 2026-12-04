'use strict';
/*
 * The words and the markup of the theme gallery, made from the themes alone (pure functions: no file access, so the tests can
 * call them with made-up themes). tools/check-themes.js reads and writes the files.
 *
 *   readme(entries, opts)           the text of themes/README.md
 *   page(html, lang, entries, opts) a page of the website ('en' = index.html, 'ar' = ar/index.html) with its "Themes" section
 *                                   made again (the first time it is put before the FAQ), and the script of its Copy buttons
 *
 * `entries` are what tools/lib/themes-data.js gives: Data.builtins() followed by Data.community() (all of them without errors).
 * `opts.sizeOf(pictureName)` says { width, height } of a picture, so the markup always matches the file.
 *
 * Every text that comes from a theme (name, author) is escaped for the place it goes to, whatever the checker lets through.
 * The text of each community theme is put into the page itself (a data block, never run) so that "Copy code" is one step with
 * nothing to load, and the Download link and README.md point to the very file.
 */
const Data = require('./themes-data.js');

const SITE = 'https://renlesss.github.io/OnDemand-for-X/';
const REPO = 'https://github.com/renlesss/OnDemand-for-X';
const SHARE = `${REPO}/blob/main/CONTRIBUTING.md#share-a-theme`;
const FORM = `${REPO}/issues/new?template=theme.yml`;

const START_PREFIX = '<!-- themes:start';
const START = `${START_PREFIX} (made by \`npm run themes:write\`: change the files of themes/ or tools/lib/themes-pages.js, not this block) -->`;
const END = '<!-- themes:end -->';

const TEXT = {
  en: {
    title: 'Themes',
    intro: 'A theme changes how the extension’s own panel looks: colours, corners, a pattern, sometimes a small animation. It never touches X itself. Some come with the extension. The others are extra themes you can import, and anyone can add one.',
    steps: [
      ['Copy the code', 'Press <em>Copy code</em> under one of the extra themes. It is a short text, with no program in it.'],
      ['Open the import box', 'In the extension’s <em>Settings</em> choose <em>Theme</em>, then <em>Import</em>.'],
      ['Paste and press Add', 'The extension checks the text, adds the theme and picks it.'],
    ],
    groupBuiltin: 'Built into the extension',
    groupExtra: 'More themes, to import',
    builtin: 'Built in',
    by: (who) => `By ${who}`,
    copy: 'Copy code',
    copied: 'Copied',
    failed: 'Could not copy',
    download: 'Download file',
    share: (a) => `Made one you like? Share it: one file is enough. ${a}.`,
    shareLink: 'How to share a theme',
    fine: 'A theme is plain data. The extension checks it before it uses it and refuses one that is hard to read. The pictures are the real extension on a simulated X page with made-up posts.',
    alt: (name) => `The “Batch finished” panel in the ${name} theme.`,
    colours: 'Colours, corners and shadow only.',
  },
  ar: {
    title: 'الثيمات',
    intro: 'الثيم يغيّر شكل لوحة الإضافة نفسها: ألوان وزوايا وزخرفة وأحياناً حركة صغيرة، وما يلمس تويتر أبداً. بعضها جاهز مع الإضافة، والباقي ثيمات إضافية تستوردها، وأي أحد يقدر يضيف ثيم.',
    steps: [
      ['انسخ الكود', 'اضغط <em>نسخ الكود</em> تحت أي ثيم من الثيمات الإضافية. هو نص قصير ما فيه أي برنامج.'],
      ['افتح خانة الاستيراد', 'من <em>الإعدادات</em> في الإضافة اختر <em>المظهر</em>، ثم <em>استيراد</em>.'],
      ['الصق واضغط إضافة', 'الإضافة تفحص النص، وتضيف الثيم وتختاره لك.'],
    ],
    groupBuiltin: 'جاهزة مع الإضافة',
    groupExtra: 'ثيمات ثانية تستوردها',
    builtin: 'جاهز مع الإضافة',
    by: (who) => `من ${who}`,
    copy: 'نسخ الكود',
    copied: 'تم النسخ',
    failed: 'ما قدرت أنسخ',
    download: 'تنزيل الملف',
    share: (a) => `سويت ثيم عجبك؟ شاركه، يكفي ملف واحد. ${a}.`,
    shareLink: 'كيف تشارك ثيم',
    fine: 'الثيم نص بيانات بس. الإضافة تفحصه قبل ما تستخدمه، وترفض اللي يصعب قراءته. الصور مرسومة بالإضافة الحقيقية على صفحة تويتر تجريبية فيها منشورات مختلقة.',
    alt: (name) => `لوحة «خلصت الدفعة» بثيم ${name}.`,
    colours: 'ألوان وزوايا وظل فقط.',
  },
};

/* ───────────────────────────── escaping ───────────────────────────── */

const html = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
// Markdown: a backslash before what could change the meaning of a line of text; line breaks become spaces
const md = (s) => String(s).replace(/\s+/g, ' ').replace(/([\\`*_[\]<>|~&$])/g, '\\$1');

/* ───────────────────────────── what a card says ───────────────────────────── */

const capital = (s) => s.charAt(0).toUpperCase() + s.slice(1);

// the written line of the project's own themes, or a line made from the data of any other theme
function about(entry, lang) {
  const t = entry.theme;
  const written = Data.ABOUT[t.id] && Data.ABOUT[t.id][lang];
  if (written) return written;
  const w = Data.WORDS[lang];
  const parts = [];
  if (t.pattern) parts.push(w.pattern[t.pattern.type]);
  if (t.scene) parts.push(w.scene[t.scene.type]);
  if (t.motion && t.motion.enter && t.motion.enter !== 'none') parts.push(w.enter[t.motion.enter]);
  return parts.length ? capital(parts.join(' · ')) : TEXT[lang].colours;
}

// "By Someone · MIT · always dark" (a built-in theme: "Built in · follows X’s light and dark"), as plain parts
function metaParts(entry, lang) {
  const t = entry.theme;
  const mode = Data.WORDS[lang].mode[t.mode];
  if (entry.kind === 'builtin') return [{ text: TEXT[lang].builtin }, { text: mode }];
  const out = [{ text: TEXT[lang].by(t.author), author: true }];
  if (t.license) out.push({ text: t.license });
  out.push({ text: mode });
  return out;
}

/* ───────────────────────────── the website ───────────────────────────── */

const prefix = (lang) => (lang === 'ar' ? '../' : '');

function card(entry, lang, opts) {
  const t = entry.theme;
  const T = TEXT[lang];
  const pre = prefix(lang);
  const looks = Data.looks(t);
  const src = (look) => `${pre}docs/themes/${Data.pictureName(t, look)}`;
  const size = opts.sizeOf(Data.pictureName(t, looks[0]));
  const name = Data.nameOfEntry(entry, lang);
  const meta = metaParts(entry, lang).map((p) => {
    if (!p.author) return html(p.text);
    // the author's name stays in its own direction inside a line of the other direction
    const [before, after] = T.by('\u0000').split('\u0000');
    return `${html(before)}<bdi>${html(t.author)}</bdi>${html(after)}`;
  }).join(' · ');
  const out = [];
  out.push(`      <li class="theme" id="theme-${html(t.id)}">`);
  out.push('        <picture>');
  if (looks.length > 1) out.push(`          <source media="(prefers-color-scheme: dark)" srcset="${html(src(looks[1]))}">`);
  out.push(`          <img src="${html(src(looks[0]))}" width="${size.width}" height="${size.height}" loading="lazy" decoding="async" alt="${html(T.alt(name))}">`);
  out.push('        </picture>');
  out.push(`        <h4><bdi>${html(name)}</bdi></h4>`);
  out.push(`        <p>${html(about(entry, lang))}</p>`);
  out.push(`        <p class="meta">${meta}</p>`);
  if (entry.kind === 'community') {
    const text = entry.text;
    // the code sits in the page as a data block: a "<" could end it early, and a theme code has no reason to hold one
    if (/</.test(text)) throw new Error(`themes/${entry.file}: the text holds a "<", which a page cannot carry safely`);
    out.push('        <div class="acts">');
    out.push(`          <button class="btn btn-secondary btn-small" type="button" data-copy-theme="code-${html(t.id)}" data-name="${html(name)}" hidden>${html(T.copy)}</button>`);
    out.push(`          <a class="btn btn-secondary btn-small" href="${html(`${pre}themes/${entry.file}`)}" download>${html(T.download)}</a>`);
    out.push('        </div>');
    out.push(`        <script type="application/json" id="code-${html(t.id)}">${text.replace(/^\uFEFF/, '').replace(/\n$/, '')}</script>`);
  }
  out.push('      </li>');
  return out.join('\n');
}

function section(entries, lang, opts) {
  const T = TEXT[lang];
  const builtin = entries.filter((e) => e.kind === 'builtin');
  const extra = entries.filter((e) => e.kind === 'community');
  const out = [];
  out.push('<section class="section" id="themes" aria-labelledby="themes-h">');
  out.push(`  <h2 id="themes-h">${html(T.title)}</h2>`);
  out.push(`  <div class="body wide" data-themes data-copy="${html(T.copy)}" data-copied="${html(T.copied)}" data-failed="${html(T.failed)}">`);
  out.push(`    <p class="intro">${html(T.intro)}</p>`);
  out.push('    <ol class="steps">');
  for (const [h, p] of T.steps) out.push(`      <li><h3>${html(h)}</h3><p>${p}</p></li>`);
  out.push('    </ol>');
  const group = (label, list) => {
    if (!list.length) return;
    out.push(`    <h3 class="group">${html(label)}</h3>`);
    out.push('    <ul class="themes">');
    for (const e of list) out.push(card(e, lang, opts));
    out.push('    </ul>');
  };
  group(T.groupBuiltin, builtin);
  group(T.groupExtra, extra);
  out.push(`    <p>${html(T.share('\u0000')).replace('\u0000', `<a href="${html(SHARE)}">${html(T.shareLink)}</a>`)}</p>`);
  out.push(`    <p class="fine">${html(T.fine)}</p>`);
  out.push('    <p class="visually-hidden" role="status" data-themes-status></p>');
  out.push('  </div>');
  out.push('</section>');
  return out.join('\n');
}

// The page with its gallery made again. The first time the section is put before the FAQ; after that it is replaced between
// the two comments. Everything else in the page is left exactly as it is.
function page(source, lang, entries, opts) {
  const block = `${START}\n${section(entries, lang, opts)}\n${END}`;
  let out;
  const a = source.indexOf(START_PREFIX);
  const b = source.indexOf(END);
  if (a >= 0 && b > a) {
    out = source.slice(0, a) + block + source.slice(b + END.length);
  } else {
    const faq = source.indexOf('<section class="section" id="faq"');
    if (faq < 0) throw new Error('the page has no FAQ section to put the themes before');
    out = `${source.slice(0, faq)}${block}\n\n${source.slice(faq)}`;
  }
  const script = `${prefix(lang)}docs/site/themes.js`;
  if (!out.includes(`src="${script}"`)) {
    const demo = /<script src="[^"]*docs\/site\/demo\.js" defer><\/script>\n/.exec(out);
    if (!demo) throw new Error('the page does not load demo.js: nowhere to add themes.js after it');
    const at = demo.index + demo[0].length;
    out = `${out.slice(0, at)}<script src="${script}" defer></script>\n${out.slice(at)}`;
  }
  return out;
}

/* ───────────────────────────── themes/README.md ───────────────────────────── */

function readmeEntry(entry, opts) {
  const t = entry.theme;
  const T = TEXT.en;
  const looks = Data.looks(t);
  const src = (look) => `../docs/themes/${Data.pictureName(t, look)}`;
  const size = opts.sizeOf(Data.pictureName(t, looks[0]));
  const name = Data.nameOfEntry(entry, 'en');
  const lines = [`### ${md(name)}`, '', '<picture>'];
  if (looks.length > 1) lines.push(`  <source media="(prefers-color-scheme: dark)" srcset="${html(src(looks[1]))}">`);
  lines.push(`  <img alt="${html(T.alt(name))}" src="${html(src(looks[0]))}" width="${Math.round(size.width / 2)}">`);
  lines.push('</picture>', '', md(about(entry, 'en')), '');
  const meta = metaParts(entry, 'en').map((p) => md(p.text));
  if (entry.kind === 'community') {
    // the file name is a link text in code: only a backtick could break it, and an id has none
    meta.push(`[\`${entry.file}\`](${encodeURI(entry.file)})`);
  }
  lines.push(meta.join(' · '), '');
  return lines.join('\n');
}

function readme(entries, opts) {
  const builtin = entries.filter((e) => e.kind === 'builtin');
  const extra = entries.filter((e) => e.kind === 'community');
  const out = [
    '# Themes',
    '',
    '<!-- Made by `npm run themes:write` from the files of this folder and the pictures in docs/themes/. Do not edit it by hand. -->',
    '',
    'Themes for [OnDemand for X](../README.md) that you can import: each `.json` file in this folder is one theme. A theme changes how the extension’s **own** panel looks (colours, corners, a pattern, sometimes a small animation) and nothing on X. It is plain data, which the extension checks before it uses it. The format is in [docs/THEMES.md](../docs/THEMES.md).',
    '',
    '## Use one',
    '',
    '1. Open the theme’s file and copy its text (on GitHub, the *Copy raw file* button).',
    '2. In the extension, open **Settings → Theme → Import**.',
    '3. Paste the text and press **Add**.',
    '',
    `The [website](${SITE}#themes) shows the same themes with a *Copy code* button.`,
    '',
    '## Share yours',
    '',
    `One file in this folder is enough, released under MIT or CC0-1.0. [How to share a theme](../CONTRIBUTING.md#share-a-theme), or send the code with the [form](${FORM}).`,
    '',
  ];
  if (extra.length) {
    out.push('## In this folder', '');
    for (const e of extra) out.push(readmeEntry(e, opts));
  }
  if (builtin.length) {
    out.push('## Built into the extension', '', 'These are chosen in the extension’s settings; there is no file to import.', '');
    for (const e of builtin) out.push(readmeEntry(e, opts));
  }
  return `${out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}

module.exports = { TEXT, START, END, SITE, REPO, SHARE, FORM, html, md, about, metaParts, card, section, page, readme };
