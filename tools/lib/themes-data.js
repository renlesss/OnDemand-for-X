'use strict';
/*
 * Shared by tools/check-themes.js (checks the community themes and writes the gallery pages) and tools/themes-gallery.cjs
 * (draws the gallery pictures): where the themes are, how to read them, and the words the gallery uses for them.
 *
 * A theme is plain data. The built-in ones live in src/themes.js; the community ones are the files themes/<id>.json
 * (the text that the extension's Export button gives). Both are checked by the SAME checker: src/themes.js.
 */
const fs = require('fs');
const path = require('path');
const Themes = require('../../src/themes.js');

const ROOT = path.resolve(__dirname, '..', '..');
// XOD_THEMES_DIR is for the tests: they point the checker at a folder of made-up files
const DIR = process.env.XOD_THEMES_DIR ? path.resolve(process.env.XOD_THEMES_DIR) : path.join(ROOT, 'themes');
const PICTURES = path.join(ROOT, 'docs', 'themes');

const LICENSES = ['MIT', 'CC0-1.0'];          // what a theme in themes/ may be released under
const MAX_FILE = Themes.CODE_MAX;             // the Import button refuses longer text, so a file must fit

// the words of the gallery (English and Arabic), by the values of the format
const WORDS = {
  en: {
    mode: { auto: 'follows X’s light and dark', light: 'always light', dark: 'always dark' },
    pattern: { dots: 'dots', grid: 'grid', stripes: 'stripes', waves: 'waves', stars: 'stars', plus: 'plus signs' },
    scene: { hourglass: 'hourglass', buddy: 'little creature', burst: 'confetti' },
    enter: { rise: 'rises in', pop: 'pops in', drop: 'drops in', fade: 'fades in' },
  },
  ar: {
    mode: { auto: 'يتبع وضع X الفاتح والداكن', light: 'فاتح دائماً', dark: 'داكن دائماً' },
    pattern: { dots: 'نقاط', grid: 'شبكة', stripes: 'خطوط مائلة', waves: 'موجات', stars: 'نجوم', plus: 'علامات زائد' },
    scene: { hourglass: 'ساعة رملية', buddy: 'مخلوق صغير', burst: 'قصاصات ملونة' },
    enter: { rise: 'تطلع من تحت', pop: 'تظهر بقفزة', drop: 'تنزل من فوق', fade: 'تظهر بالتدريج' },
  },
};

// one line about the look of the themes the project itself writes (a theme file has no description field: the format
// is the same one the extension reads, so the gallery describes any other theme from its data alone)
const ABOUT = {
  default: { en: 'The plain look the extension always had.', ar: 'الشكل البسيط اللي كانت عليه الإضافة دائماً.' },
  calm: { en: 'Soft greens, very round corners and a quiet dot pattern.', ar: 'أخضر هادئ وزوايا مدوّرة جداً ونقاط خفيفة في الخلفية.' },
  midnight: { en: 'Deep blue, a little starfield and a strong shadow.', ar: 'أزرق عميق ونجوم صغيرة وظل قوي.' },
  sand: { en: 'Warm paper and teal. A small creature looks over the edge, follows your pointer with its eyes, blinks and hops.', ar: 'ورق دافئ وأخضر مزرق. مخلوق صغير يطل من حافة اللوحة، تتبع عيناه مؤشرك ويرمش ويقفز.' },
  neon: { en: 'Dark violet with a magenta button, a glowing edge and a grid. Confetti when the panel appears.', ar: 'بنفسجي داكن وزر وردي وحافة متوهجة وشبكة. تتطاير قصاصات ملونة لما تظهر اللوحة.' },
  paper: { en: 'A squared notebook page, sharp corners, a hard shadow and a red pen button.', ar: 'ورقة دفتر مربعات وزوايا حادة وظل صلب وزر بلون قلم أحمر.' },
  hourglass: { en: 'The project’s colours. An hourglass above the title turns over when the panel appears and runs while you wait.', ar: 'ألوان المشروع. ساعة رملية فوق العنوان تنقلب لما تظهر اللوحة وينزل رملها وأنت تنتظر.' },
  sunset: { en: 'Warm cream and burnt orange with soft waves. The panel rises in.', ar: 'كريمي دافئ وبرتقالي محروق وموجات خفيفة. اللوحة تطلع من تحت.' },
  ocean: { en: 'Cool blues, bubble dots and a glow. A little creature peeks over the edge.', ar: 'أزرق بارد ونقاط كالفقاعات وتوهج. مخلوق صغير يطل من حافة اللوحة.' },
  mono: { en: 'Plain black and white, sharp corners, a hard shadow and thin stripes.', ar: 'أبيض وأسود صريح وزوايا حادة وظل صلب وخطوط رفيعة.' },
  cherry: { en: 'Cherry pink with tiny stars. Confetti when the panel pops in.', ar: 'وردي كرزي ونجوم صغيرة. تتطاير قصاصات لما تظهر اللوحة بقفزة.' },
  terminal: { en: 'Green on black like an old terminal, with sharp corners and a green glow.', ar: 'أخضر على أسود مثل الطرفيات القديمة، بزوايا حادة وتوهج أخضر.' },
};

// the pictures a theme needs: one for each look it can have. A theme that follows X is drawn on a light and on a dark
// page (X's "dim" uses the dark palette); any other theme looks the same on every page.
function looks(theme) {
  if (theme.mode === 'auto') return [{ suffix: '-light', x: 'light', palette: 'light' }, { suffix: '-dark', x: 'dark', palette: 'dark' }];
  return [{ suffix: '', x: theme.mode, palette: theme.mode }];
}

const pictureName = (theme, look) => `${theme.id}${look.suffix}.png`;

// "follows X's light and dark · waves · little creature · pops in"
function features(theme, lang) {
  const w = WORDS[lang];
  const out = [w.mode[theme.mode]];
  if (theme.pattern) out.push(w.pattern[theme.pattern.type]);
  if (theme.scene) out.push(w.scene[theme.scene.type]);
  if (theme.motion && theme.motion.enter && theme.motion.enter !== 'none') out.push(w.enter[theme.motion.enter]);
  return out.filter(Boolean);
}

const nameOf = (theme, lang) => Themes.nameOf(theme, lang);

// The name a page shows for an entry. A built-in theme has its names in the locale files, as in the extension itself (its own
// data only has the English one); any other theme has its names in its data.
const locales = {};
const locale = (lang) => locales[lang] || (locales[lang] = JSON.parse(fs.readFileSync(path.join(ROOT, 'locales', `${lang}.json`), 'utf8')));
function nameOfEntry(entry, lang) {
  if (entry.kind === 'builtin') {
    let words = {};
    try { words = locale(lang); } catch (e) { words = {}; }
    return words[`theme_${entry.id}`] || nameOf(entry.theme, lang);
  }
  return nameOf(entry.theme, lang);
}

function builtins() {
  return Themes.list().map((t) => ({ kind: 'builtin', id: t.id, theme: t, file: null, errors: [] }));
}

/*
 * Every file of themes/: { kind: 'community', id, file, text, theme (checked, or null), errors }.
 * The rules are those of the gallery: the theme checker in strict mode with no error and no warning (as for the built-in
 * themes: a warning is reported as an error), a file that fits the Import limit, the file named after the id, a licence
 * the project can pass on, an author, and an id and a name that no other theme has.
 * Files that start with a dot (.DS_Store, .gitkeep) are not themes and are left alone; README.md is the generated page.
 */
function community(dir = DIR) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const seen = new Map();
  const builtinIds = new Set(Themes.ids());
  const all = fs.readdirSync(dir).sort();
  for (const file of all) {
    if (file === 'README.md' || file.startsWith('.')) continue;
    const full = path.join(dir, file);
    const entry = { kind: 'community', id: file.replace(/\.json$/, ''), file, text: '', theme: null, errors: [] };
    out.push(entry);
    if (!fs.statSync(full).isFile()) { entry.errors.push('folders do not belong in themes/: one .json file per theme'); continue; }
    if (!file.endsWith('.json')) { entry.errors.push('only .json theme files (and README.md) belong in themes/'); continue; }
    entry.text = fs.readFileSync(full, 'utf8');
    if (entry.text.length > MAX_FILE) { entry.errors.push(`the file has ${entry.text.length} characters; the Import button takes at most ${MAX_FILE}`); continue; }
    let raw;
    try { raw = JSON.parse(entry.text.replace(/^﻿/, '')); } catch (e) { entry.errors.push('the file is not valid JSON'); continue; }
    const r = Themes.validate(raw, { strict: true });
    entry.errors.push(...r.errors);
    entry.errors.push(...r.warnings.map((w) => `${w} (a theme in themes/ must be easy to read everywhere: no warnings)`));
    if (!r.ok) continue;
    entry.theme = r.theme;
    entry.id = r.theme.id;
    if (file !== `${r.theme.id}.json`) entry.errors.push(`the file must be named after the theme's id: ${r.theme.id}.json`);
    if (builtinIds.has(r.theme.id)) entry.errors.push(`the id "${r.theme.id}" belongs to a built-in theme`);
    if (seen.has(r.theme.id)) entry.errors.push(`the id "${r.theme.id}" is already used by ${seen.get(r.theme.id)}`);
    else seen.set(r.theme.id, file);
    if (!r.theme.author) entry.errors.push('"author" is required (your name or handle)');
    if (!LICENSES.includes(r.theme.license)) entry.errors.push(`"license" must be one of: ${LICENSES.join(', ')}`);
    // the pages show these as plain words: a web address in them would become a link on some pages
    const words = [r.theme.author, ...(typeof r.theme.name === 'string' ? [r.theme.name] : Object.values(r.theme.name || {}))];
    if (words.some((w) => typeof w === 'string' && /:\/\/|www\./i.test(w))) entry.errors.push('the name and the author are plain words, not web addresses (no "://" and no "www.")');
  }
  // two themes with the same name would look like one in the picker
  const names = new Map();
  for (const e of out) {
    if (!e.theme) continue;
    const key = nameOf(e.theme, 'en').trim().toLowerCase();
    const bi = Themes.list().find((b) => nameOf(b, 'en').trim().toLowerCase() === key);
    if (bi) e.errors.push(`the name "${nameOf(e.theme, 'en')}" is the name of the built-in theme ${bi.id}`);
    if (names.has(key)) e.errors.push(`the name "${nameOf(e.theme, 'en')}" is already used by ${names.get(key)}`);
    else names.set(key, e.file);
  }
  return out;
}

module.exports = { Themes, ROOT, DIR, PICTURES, LICENSES, MAX_FILE, WORDS, ABOUT, looks, pictureName, features, nameOf, nameOfEntry, builtins, community };
