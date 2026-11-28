/*
 * OnDemand for X — themes (the data and the rules; no DOM and no browser API, so the same file runs in the extension,
 * in Node (tests, tools) and on the project website)
 *
 * A theme only PAINTS the extension's own interface (the small chip, the "batch finished" panel, the settings sheet):
 * colours, corner shape, shadow, a background pattern, one animated scene and one entrance motion. It cannot move or
 * resize anything, run code, load anything or reach X's page. validate() builds a NEW object out of the known fields
 * only, so nothing else that a pasted theme carries survives, and it refuses a theme whose text would be hard to read.
 *
 * The format is described in docs/THEMES.md.
 */
(() => {
  'use strict';

  const FORMAT = 1;
  const DEFAULT_ID = 'default';

  const COLOR_KEYS = ['bg', 'fg', 'muted', 'border', 'soft', 'accent', 'accentFg'];
  const MODES = ['auto', 'light', 'dark'];
  const RADII = ['soft', 'round', 'sharp'];
  const SHADOWS = ['soft', 'strong', 'glow', 'hard', 'none'];
  const PATTERNS = ['dots', 'grid', 'stripes', 'waves', 'stars', 'plus'];
  const SCENES = ['hourglass', 'buddy', 'burst'];
  const ENTERS = ['none', 'rise', 'pop', 'drop', 'fade'];
  const COLOR_REFS = ['fg', 'muted', 'accent', 'border'];     // a pattern or scene colour may name a colour of the palette

  const TOP_KEYS = ['format', 'id', 'name', 'author', 'license', 'mode', 'light', 'dark', 'radius', 'shadow', 'pattern', 'scene', 'motion'];

  // the custom properties a theme sets on the interface's root (the style sheet holds the default for each of them)
  const VAR_NAMES = ['--xod-bg', '--xod-fg', '--xod-muted', '--xod-border', '--xod-soft', '--xod-accent', '--xod-accent-hover',
    '--xod-accent-fg', '--xod-warn', '--xod-shadow', '--xod-r-panel', '--xod-r-btn', '--xod-r-chip', '--xod-r-knob', '--xod-r-field', '--xod-speed'];

  const RADIUS_VARS = {
    soft: { panel: '18px', btn: '999px', chip: '999px', knob: '50%', field: '10px' },
    round: { panel: '28px', btn: '999px', chip: '999px', knob: '50%', field: '14px' },
    sharp: { panel: '6px', btn: '6px', chip: '8px', knob: '6px', field: '4px' },
  };

  // How readable the text has to be (WCAG contrast ratios). Below "must" the theme is refused, below "should" it is
  // accepted with a warning. The button label only has to reach 3 because the default blue button reaches 3.0 itself.
  const MUST = { text: 4.5, muted: 3.5, label: 3, icon: 3.5, accent: 1.5 };
  const SHOULD = { muted: 4.5, label: 4.5, accent: 3 };

  const NAME_MAX = 28;
  const AUTHOR_MAX = 40;
  const LICENSE_MAX = 24;

  const MAX_CUSTOM = 12;                     // the themes a person can keep on the device (made in the editor or imported)
  const CODE_MAX = 16000;                    // the longest theme code that is read, in characters (a real theme is about 1 KB)
  const ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

  /* ───────────────────────────── colours ───────────────────────────── */

  function parseColor(text) {
    const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(typeof text === 'string' ? text.trim() : '');
    if (!m) return null;
    let h = m[1];
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }

  const hex2 = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  const toHex = (c) => `#${hex2(c[0])}${hex2(c[1])}${hex2(c[2])}`;
  const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

  function luminance(c) {
    const f = (v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
  }

  // WCAG contrast ratio of two colours given as "#rrggbb" or "#rgb" (1 = identical, 21 = black on white)
  function contrast(a, b) {
    const ca = typeof a === 'string' ? parseColor(a) : a;
    const cb = typeof b === 'string' ? parseColor(b) : b;
    if (!ca || !cb) return 0;
    const la = luminance(ca);
    const lb = luminance(cb);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  }

  // the colour of the button while the pointer is over it: pushed away from the label colour (a button with a lighter
  // label gets darker, one with a darker label gets lighter), so the label gets more readable, never less
  function hoverOf(accent, accentFg) {
    const a = parseColor(accent);
    const f = parseColor(accentFg);
    return toHex(mix(a, luminance(f) > luminance(a) ? [0, 0, 0] : [255, 255, 255], 0.1));
  }

  // The red of the chip's "something is wrong" text. The style sheet keeps its own red for the default look; every other
  // theme gets the same red moved just far enough (darker on a light background, lighter on a dark one) to reach the
  // contrast that the secondary text has to reach, so a warning is never harder to read than the text around it.
  const WARN = '#f4212e';
  function warnOn(bg) {
    const b = parseColor(bg);
    const red = parseColor(WARN);
    if (contrast(red, b) >= SHOULD.muted) return WARN;
    const toward = luminance(b) > 0.179 ? [0, 0, 0] : [255, 255, 255];        // 0.179: where black and white are equally far
    for (let i = 1; i <= 20; i++) {
      const c = toHex(mix(red, toward, i / 20));                   // the contrast of the colour as it is written, rounding included
      if (contrast(c, b) >= SHOULD.muted) return c;
    }
    return toHex(toward);
  }

  /* ───────────────────────────── validation ───────────────────────────── */

  const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  // No markup characters, no control characters (the C0 and C1 ones, the line and paragraph separators, a lone half of a
  // surrogate pair) and none of the invisible "format" characters that hide or reorder text (zero-width space, direction
  // marks, embeddings and isolates, invisible operators, soft hyphen, tag characters) or draw nothing at all (the Hangul
  // and Braille blanks). The two joiners stay: some scripts (Persian, Indic) and emoji sequences need them.
  const PLAIN_TEXT = /^(?:[\u200c\u200d]|[^<>\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\u2800\u3164\uffa0])+$/u;
  const LANG_CODE = /^[a-z]{2,3}(-[A-Z][A-Za-z]{1,3})?$/;

  /*
   * A copy of untrusted input made of plain data only, taken before anything is checked. Every property is read exactly
   * once (a getter or a Proxy could answer differently the second time, after the check has passed), only own enumerable
   * string keys are copied, a key such as "__proto__" becomes an ordinary key of an object without a prototype, and the
   * size and the depth are bounded. Throws on anything that is not plain data.
   */
  const SNAPSHOT_MAX_NODES = 600;
  const SNAPSHOT_MAX_DEPTH = 5;
  function snapshot(input) {
    let nodes = 0;
    const walk = (v, depth) => {
      if (++nodes > SNAPSHOT_MAX_NODES) throw new Error('too large');
      const kind = typeof v;
      if (v === null || v === undefined || kind === 'string' || kind === 'number' || kind === 'boolean') return v;
      if (kind !== 'object' || depth >= SNAPSHOT_MAX_DEPTH) throw new Error('not plain data');
      if (Array.isArray(v)) {
        const n = v.length;
        if (n > SNAPSHOT_MAX_NODES) throw new Error('too large');
        const list = [];
        for (let i = 0; i < n; i++) list.push(walk(v[i], depth + 1));
        return list;
      }
      const keys = Object.keys(v);
      if (keys.length > SNAPSHOT_MAX_NODES) throw new Error('too large');
      const copy = Object.create(null);
      for (const k of keys) copy[k] = walk(v[k], depth + 1);
      return copy;
    };
    return walk(input, 0);
  }

  function text(v, max) {
    if (typeof v !== 'string') return null;
    const t = v.trim();
    return t && t.length <= max && PLAIN_TEXT.test(t) ? t : null;
  }

  function palette(raw, path, errors, strict) {
    if (!isObject(raw)) { errors.push(`${path}: must be an object with the colours ${COLOR_KEYS.join(', ')}`); return null; }
    const out = {};
    let ok = true;
    for (const k of COLOR_KEYS) {
      const c = has(raw, k) ? parseColor(raw[k]) : null;
      if (!c) { errors.push(`${path}.${k}: must be a colour written #rgb or #rrggbb`); ok = false; } else out[k] = toHex(c);
    }
    if (strict) for (const k of Object.keys(raw)) if (!COLOR_KEYS.includes(k)) errors.push(`${path}.${k}: unknown colour name`);
    return ok ? out : null;
  }

  function number(raw, path, min, max, fallback, errors) {
    if (raw === undefined) return fallback;
    if (typeof raw !== 'number' || !isFinite(raw) || raw < min || raw > max) { errors.push(`${path}: must be a number from ${min} to ${max}`); return fallback; }
    return Math.round(raw * 100) / 100;
  }

  function colorRef(raw, path, fallback, errors) {
    if (raw === undefined) return fallback;
    if (COLOR_REFS.includes(raw)) return raw;
    const c = parseColor(raw);
    if (c) return toHex(c);
    errors.push(`${path}: must be one of ${COLOR_REFS.join(', ')} or a colour written #rgb or #rrggbb`);
    return fallback;
  }

  function pickOne(raw, path, list, fallback, errors) {
    if (raw === undefined) return fallback;
    if (list.includes(raw)) return raw;
    errors.push(`${path}: must be one of ${list.join(', ')}`);
    return fallback;
  }

  function colorOf(ref, p) {
    return COLOR_REFS.includes(ref) ? p[ref] : ref;
  }

  /*
   * Every contrast that decides whether one palette can be read, as a list of { id, what, ratio, min, soft, level }.
   * level: "bad" (below min: refused), "warn" (below soft: accepted with a warning) or "ok". With a pattern, the text is
   * also tried on the background mixed with the pattern at its full strength: the worst a text can sit on. The editor
   * shows this list; validate() turns it into its errors and warnings.
   */
  function readability(p, pattern) {
    const out = [];
    const add = (id, a, b, min, soft, what) => {
      const ratio = contrast(a, b);
      out.push({ id, what, ratio, min, soft: soft || 0, level: ratio < min ? 'bad' : (soft && ratio < soft ? 'warn' : 'ok') });
    };
    add('text', p.fg, p.bg, MUST.text, 0, 'the text on the background');
    add('muted', p.muted, p.bg, MUST.muted, SHOULD.muted, 'the secondary text on the background');
    add('icon', p.fg, p.soft, MUST.icon, 0, 'the settings icon on its button');
    add('label', p.accentFg, p.accent, MUST.label, SHOULD.label, 'the label of the main button');
    add('accent', p.accent, p.bg, MUST.accent, SHOULD.accent, 'the main button against the background');
    if (pattern) {
      const worst = toHex(mix(parseColor(p.bg), parseColor(colorOf(pattern.color, p)), pattern.opacity));
      add('patText', p.fg, worst, MUST.text, 0, 'the text on the pattern');
      add('patMuted', p.muted, worst, MUST.muted, 0, 'the secondary text on the pattern');
    }
    return out;
  }

  function checkReadable(p, pattern, path, errors, warnings) {
    for (const r of readability(p, pattern)) {
      if (r.level === 'bad') errors.push(`${path}: ${r.what} is hard to read (contrast ${r.ratio.toFixed(1)}, at least ${r.min} is needed)`);
      else if (r.level === 'warn') warnings.push(`${path}: ${r.what} could be easier to read (contrast ${r.ratio.toFixed(1)}, ${r.soft} is better)`);
    }
  }

  /*
   * validate(raw, { strict }) -> { ok, errors, warnings, theme }
   *   theme is a new, frozen object made of the known fields only (null when there are errors).
   *   strict also refuses unknown fields (the gallery and the tests use it; the extension just ignores them).
   */
  function validate(input, opts) {
    const strict = !!(opts && opts.strict);
    const errors = [];
    const warnings = [];
    const fail = () => ({ ok: false, errors, warnings, theme: null });

    let raw;                                       // from here on only this copy is read, never the input again
    try { raw = snapshot(input); } catch (e) { errors.push('a theme must be plain data (objects, lists, texts and numbers) and not too large'); return fail(); }
    if (!isObject(raw)) { errors.push('a theme must be an object'); return fail(); }
    if (strict) for (const k of Object.keys(raw)) if (!TOP_KEYS.includes(k)) errors.push(`${k}: unknown field`);

    if (raw.format !== FORMAT) errors.push(`format: must be ${FORMAT}`);

    const id = typeof raw.id === 'string' && ID_RE.test(raw.id) ? raw.id : null;
    if (!id) errors.push('id: lowercase letters, digits and dashes, 1 to 32 characters, starting with a letter or digit');

    let name = null;
    if (typeof raw.name === 'string') {
      name = text(raw.name, NAME_MAX);
    } else if (isObject(raw.name)) {
      const codes = Object.keys(raw.name);
      const map = {};
      let ok = codes.length > 0 && codes.length <= 40;
      for (const code of codes) {
        const t = LANG_CODE.test(code) ? text(raw.name[code], NAME_MAX) : null;
        if (t) map[code] = t; else ok = false;
      }
      if (ok) name = map;
    }
    if (!name) errors.push(`name: a plain text of 1 to ${NAME_MAX} characters, or an object of such texts by language code`);

    let author;
    if (raw.author !== undefined) { author = text(raw.author, AUTHOR_MAX); if (!author) errors.push(`author: a plain text of 1 to ${AUTHOR_MAX} characters`); }
    let license;
    if (raw.license !== undefined) { license = text(raw.license, LICENSE_MAX); if (!license) errors.push(`license: a plain text of 1 to ${LICENSE_MAX} characters`); }

    const mode = pickOne(raw.mode, 'mode', MODES, undefined, errors);
    if (raw.mode === undefined) errors.push(`mode: must be one of ${MODES.join(', ')}`);

    const light = raw.light !== undefined || mode !== 'dark' ? palette(raw.light, 'light', errors, strict) : null;
    const dark = raw.dark !== undefined || mode !== 'light' ? palette(raw.dark, 'dark', errors, strict) : null;

    const radius = pickOne(raw.radius, 'radius', RADII, 'soft', errors);
    const shadow = pickOne(raw.shadow, 'shadow', SHADOWS, 'soft', errors);

    let pattern = null;
    if (raw.pattern !== undefined && raw.pattern !== null) {
      if (!isObject(raw.pattern)) errors.push('pattern: must be an object');
      else {
        if (strict) for (const k of Object.keys(raw.pattern)) if (!['type', 'color', 'opacity', 'scale'].includes(k)) errors.push(`pattern.${k}: unknown field`);
        const type = pickOne(raw.pattern.type, 'pattern.type', PATTERNS, null, errors);
        if (raw.pattern.type === undefined) errors.push(`pattern.type: must be one of ${PATTERNS.join(', ')}`);
        if (type) {
          pattern = {
            type,
            color: colorRef(raw.pattern.color, 'pattern.color', 'muted', errors),
            opacity: number(raw.pattern.opacity, 'pattern.opacity', 0.04, 0.3, 0.14, errors),
            scale: number(raw.pattern.scale, 'pattern.scale', 0.5, 3, 1, errors),
          };
        }
      }
    }

    let scene = null;
    if (raw.scene !== undefined && raw.scene !== null) {
      if (!isObject(raw.scene)) errors.push('scene: must be an object');
      else {
        if (strict) for (const k of Object.keys(raw.scene)) if (!['type', 'color', 'speed'].includes(k)) errors.push(`scene.${k}: unknown field`);
        const type = pickOne(raw.scene.type, 'scene.type', SCENES, null, errors);
        if (raw.scene.type === undefined) errors.push(`scene.type: must be one of ${SCENES.join(', ')}`);
        if (type) {
          scene = {
            type,
            color: colorRef(raw.scene.color, 'scene.color', 'accent', errors),
            speed: number(raw.scene.speed, 'scene.speed', 0.5, 2, 1, errors),
          };
        }
      }
    }

    let motion = { enter: 'none' };
    if (raw.motion !== undefined && raw.motion !== null) {
      if (!isObject(raw.motion)) errors.push('motion: must be an object');
      else {
        if (strict) for (const k of Object.keys(raw.motion)) if (k !== 'enter') errors.push(`motion.${k}: unknown field`);
        motion = { enter: pickOne(raw.motion.enter, 'motion.enter', ENTERS, 'none', errors) };
      }
    }

    if (mode === 'light' && !light && !errors.some((e) => e.startsWith('light'))) errors.push('light: a palette is needed in this mode');
    if (mode === 'dark' && !dark && !errors.some((e) => e.startsWith('dark'))) errors.push('dark: a palette is needed in this mode');

    // readability: every palette the theme can show
    if (!errors.length) {
      if ((mode === 'light' || mode === 'auto') && light) checkReadable(light, pattern, 'light', errors, warnings);
      if ((mode === 'dark' || mode === 'auto') && dark) checkReadable(dark, pattern, 'dark', errors, warnings);
    }
    if (errors.length) return fail();

    const theme = { format: FORMAT, id, name, mode, radius, shadow, motion };
    if (author) theme.author = author;
    if (license) theme.license = license;
    if (light) theme.light = light;
    if (dark) theme.dark = dark;
    if (pattern) theme.pattern = pattern;
    if (scene) theme.scene = scene;
    return { ok: true, errors, warnings, theme: deepFreeze(theme) };
  }

  function deepFreeze(o) {
    if (o && typeof o === 'object' && !Object.isFrozen(o)) {
      Object.freeze(o);
      for (const k of Object.keys(o)) deepFreeze(o[k]);
    }
    return o;
  }

  /* ───────────────────────────── from a theme to what is painted ───────────────────────────── */

  function shadowOf(kind, dark, p) {
    switch (kind) {
      case 'none': return 'none';
      case 'strong': return dark ? '0 16px 44px rgba(0, 0, 0, 0.8)' : '0 16px 44px rgba(15, 20, 25, 0.38)';
      case 'glow': {
        const [r, g, b] = parseColor(p.accent);
        return `0 0 0 1px rgba(${r}, ${g}, ${b}, 0.5), 0 10px 40px rgba(${r}, ${g}, ${b}, 0.4)`;
      }
      case 'hard': return `5px 5px 0 ${p.border}`;
      default: return dark ? '0 10px 30px rgba(0, 0, 0, 0.65)' : '0 10px 30px rgba(15, 20, 25, 0.22)';
    }
  }

  // which palette is shown: a theme that follows X (mode "auto") takes the one that matches X's own light or dark
  function paletteOf(theme, xDark) {
    const dark = theme.mode === 'auto' ? !!xDark : theme.mode === 'dark';
    return { dark, colors: (dark ? theme.dark : theme.light) || theme.light || theme.dark };
  }

  /*
   * resolve(theme, xDark) -> { id, dark, scheme, isDefault, vars, pattern, scene, enter }
   *   vars: the custom properties to set on the interface's root (empty for the default theme: the style sheet's own
   *   values are the default look, exactly as before themes existed).
   */
  function resolve(theme, xDark) {
    const { dark, colors: p } = paletteOf(theme, xDark);
    const out = { id: theme.id, dark, scheme: dark ? 'dark' : 'light', isDefault: false, vars: {}, pattern: null, scene: null, enter: 'none' };
    if (theme.builtin === true && theme.id === DEFAULT_ID) { out.isDefault = true; return out; }
    const v = out.vars;
    v['--xod-bg'] = p.bg;
    v['--xod-fg'] = p.fg;
    v['--xod-muted'] = p.muted;
    v['--xod-border'] = p.border;
    v['--xod-soft'] = p.soft;
    v['--xod-accent'] = p.accent;
    v['--xod-accent-hover'] = hoverOf(p.accent, p.accentFg);
    v['--xod-accent-fg'] = p.accentFg;
    v['--xod-warn'] = warnOn(p.bg);
    v['--xod-shadow'] = shadowOf(theme.shadow, dark, p);
    const r = RADIUS_VARS[theme.radius] || RADIUS_VARS.soft;
    v['--xod-r-panel'] = r.panel;
    v['--xod-r-btn'] = r.btn;
    v['--xod-r-chip'] = r.chip;
    v['--xod-r-knob'] = r.knob;
    v['--xod-r-field'] = r.field;
    if (theme.pattern) out.pattern = { type: theme.pattern.type, color: colorOf(theme.pattern.color, p), opacity: theme.pattern.opacity, scale: theme.pattern.scale };
    if (theme.scene) {
      out.scene = { type: theme.scene.type, color: colorOf(theme.scene.color, p), speed: theme.scene.speed };
      v['--xod-speed'] = String(theme.scene.speed);
    }
    out.enter = theme.motion ? theme.motion.enter : 'none';
    return out;
  }

  // the entrance of the "batch finished" panel (the panel is centred with translateX(-50%), which every frame keeps)
  const C = 'translateX(-50%)';
  const ENTER_FRAMES = {
    rise: [{ opacity: 0, transform: `${C} translateY(18px)` }, { opacity: 1, transform: `${C} translateY(0)` }],
    pop: [{ opacity: 0, transform: `${C} scale(0.9)` }, { opacity: 1, transform: `${C} scale(1.03)`, offset: 0.6 }, { opacity: 1, transform: `${C} scale(1)` }],
    drop: [{ opacity: 0, transform: `${C} translateY(-28px)` }, { opacity: 1, transform: `${C} translateY(4px)`, offset: 0.65 }, { opacity: 1, transform: `${C} translateY(0)` }],
    fade: [{ opacity: 0 }, { opacity: 1 }],
  };
  // plain: the frames without the centring, for a box that is not centred with translateX(-50%) (the editor's preview)
  const enterFrames = (kind, plain) => (has(ENTER_FRAMES, kind) ? ENTER_FRAMES[kind] : [])
    .map((f) => (plain && f.transform ? { ...f, transform: f.transform.replace(`${C} `, '') } : { ...f }));

  // a theme's name in a language: that language, its main language, English, then whatever is there
  function nameOf(theme, lang) {
    if (typeof theme.name === 'string') return theme.name;
    const l = String(lang || 'en');
    const pick = (k) => (has(theme.name, k) && typeof theme.name[k] === 'string' ? theme.name[k] : '');
    return pick(l) || pick(l.split('-')[0]) || pick('en') || pick(Object.keys(theme.name)[0]);
  }

  /* ───────────────────────────── the person's own themes: codes, ids, names, the editor's working copy ───────────────────────────── */

  /*
   * parseCode(text, taken) -> { ok, reason, errors, warnings, theme, renamed }
   *   `text` is what a person pastes or loads from a file: a theme code (JSON). It goes through the same validate() as every
   *   other theme. reason: "empty", "large", "json" (not JSON) or "theme" (the checker's errors are in `errors`).
   *   `taken` lists the ids already in use: the built-in ids always count too, and a clash gives the theme a new id
   *   (`renamed`), so an imported theme never replaces another one.
   */
  function parseCode(text, taken) {
    const fail = (reason, errors) => ({ ok: false, reason, errors: errors || [], warnings: [], theme: null, renamed: false });
    if (typeof text !== 'string') return fail('empty');
    let t = text;
    if (t.charCodeAt(0) === 0xfeff) t = t.slice(1);               // the byte order mark that some editors put in front of a file
    if (t.length > CODE_MAX) return fail('large');
    t = t.trim();
    if (!t) return fail('empty');
    let raw;
    try { raw = JSON.parse(t); } catch (e) { return fail('json'); }
    const r = validate(raw);
    if (!r.ok) return fail('theme', r.errors);
    let theme = r.theme;
    const free = uniqueId(theme.id, new Set([...BUILTIN.map((b) => b.id), ...(taken || [])]));
    if (free !== theme.id) {
      const again = validate({ ...theme, id: free });
      if (!again.ok) return fail('theme', again.errors);
      theme = again.theme;
    }
    return { ok: true, reason: '', errors: [], warnings: r.warnings, theme, renamed: free !== r.theme.id };
  }

  // the theme as text a person can copy or save (the same fields, in the order of the documentation, one palette per line)
  function exportCode(theme) {
    const one = (o) => `{ ${Object.keys(o).map((k) => `${JSON.stringify(k)}: ${JSON.stringify(o[k])}`).join(', ')} }`;
    const rows = [];
    for (const k of TOP_KEYS) {
      if (!has(theme, k) || theme[k] === undefined) continue;
      rows.push(`  ${JSON.stringify(k)}: ${isObject(theme[k]) ? one(theme[k]) : JSON.stringify(theme[k])}`);
    }
    return `{\n${rows.join(',\n')}\n}\n`;
  }

  // an id that is not in `taken` (a Set or a list): the wanted one, or it with -2, -3 ... added
  function uniqueId(base, taken) {
    const used = taken instanceof Set ? taken : new Set(taken || []);
    const b = typeof base === 'string' && ID_RE.test(base) ? base : 'theme';
    if (!used.has(b)) return b;
    for (let n = 2; n < 1000; n++) {
      const tail = `-${n}`;
      const id = b.slice(0, 32 - tail.length).replace(/-+$/, '') + tail;
      if (!used.has(id)) return id;
    }
    throw new Error('no free id');
  }

  // an id made out of a name: lowercase letters and digits, accents removed (a name in another script gives "theme")
  function slug(name) {
    const s = String(name == null ? '' : name).toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '')
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24).replace(/-+$/, '');
    return s || 'theme';
  }

  // what a name field may hold: the characters a name may have (see PLAIN_TEXT), at most NAME_MAX
  function cleanName(v) {
    let out = '';
    for (const ch of String(v == null ? '' : v)) if (PLAIN_TEXT.test(ch) && out.length + ch.length <= NAME_MAX) out += ch;
    return out;
  }

  // a name for a copy: "Calm" -> "Calm 2" (or the next number that is free); `taken` lists the names in use
  function copyName(name, taken) {
    const used = new Set(taken || []);
    const base = String(name == null ? '' : name).replace(/ \d+$/, '').trim() || 'Theme';
    for (let n = 2; n < 1000; n++) {
      const tail = ` ${n}`;
      let head = '';
      for (const ch of base) { if (head.length + ch.length > NAME_MAX - tail.length) break; head += ch; }
      const cand = head.trimEnd() + tail;
      if (!used.has(cand)) return cand;
    }
    throw new Error('no free name');
  }

  /*
   * loadCustom(stored) -> the saved themes, each one checked again (what is in storage is not trusted either)
   *   `stored` is { v: 1, list: [...] } or just the list. At most MAX_CUSTOM themes survive, in order; a theme that fails
   *   the checker, repeats an id or takes the id of a built-in theme is dropped.
   */
  function loadCustom(stored) {
    let list = stored;
    if (isObject(stored)) list = stored.list;
    if (!Array.isArray(list)) return [];
    const seen = new Set(BUILTIN.map((b) => b.id));
    const out = [];
    const n = Math.min(list.length, MAX_CUSTOM * 3);
    for (let i = 0; i < n && out.length < MAX_CUSTOM; i++) {
      let r;
      try { r = validate(list[i]); } catch (e) { continue; }
      if (!r.ok || seen.has(r.theme.id)) continue;
      seen.add(r.theme.id);
      out.push(r.theme);
    }
    return out;
  }

  // the editor's working copy of a theme: every field present, so a field can be switched off and on again without losing its settings
  function draftOf(theme, lang) {
    const pal = (shade) => Object.assign({}, theme[shade] || DEFAULT_THEME[shade]);
    const shown = nameOf(theme, lang);
    return {
      id: theme.id,
      name: shown,
      nameShown: shown,                                     // while the name is untouched, a name given in several languages is kept as it is
      nameMap: typeof theme.name === 'object' ? Object.assign({}, theme.name) : null,
      mode: theme.mode,
      light: pal('light'),
      dark: pal('dark'),
      radius: theme.radius || 'soft',
      shadow: theme.shadow || 'soft',
      pattern: theme.pattern ? Object.assign({}, theme.pattern) : null,
      scene: theme.scene ? Object.assign({}, theme.scene) : null,
      enter: theme.motion ? theme.motion.enter : 'none',
      author: theme.author,
      license: theme.license,
    };
  }

  // the working copy as a theme to hand to validate() (a new theme has no id yet: a placeholder stands in)
  function themeOf(d) {
    const t = { format: FORMAT, id: d.id || 'draft', name: d.nameMap && d.name === d.nameShown ? d.nameMap : d.name, mode: d.mode };
    if (d.author) t.author = d.author;
    if (d.license) t.license = d.license;
    if (d.mode !== 'dark') t.light = d.light;
    if (d.mode !== 'light') t.dark = d.dark;
    t.radius = d.radius;
    t.shadow = d.shadow;
    if (d.pattern) t.pattern = d.pattern;
    if (d.scene) t.scene = d.scene;
    t.motion = { enter: d.enter };
    return t;
  }

  /* ───────────────────────────── the themes that ship with the extension ───────────────────────────── */

  const DEFAULT_THEME = {
    format: FORMAT, id: DEFAULT_ID, name: { en: 'Default' }, mode: 'auto',
    // these two palettes ARE the values in content.css; a test keeps them equal
    light: { bg: '#ffffff', fg: '#0f1419', muted: '#536471', border: '#cfd9de', soft: '#eff3f4', accent: '#1d9bf0', accentFg: '#ffffff' },
    dark: { bg: '#000000', fg: '#e7e9ea', muted: '#71767b', border: '#2f3336', soft: '#16181c', accent: '#1d9bf0', accentFg: '#ffffff' },
  };

  const BUILTIN_SOURCES = [
    DEFAULT_THEME,
    {
      format: FORMAT, id: 'calm', name: { en: 'Calm' }, author: 'OnDemand for X', license: 'MIT', mode: 'auto',
      light: { bg: '#f3f6f4', fg: '#1b2a23', muted: '#4f6258', border: '#d2ddd6', soft: '#e2ebe5', accent: '#2b7a59', accentFg: '#ffffff' },
      dark: { bg: '#131b17', fg: '#e3ede7', muted: '#93a89c', border: '#2a382f', soft: '#1c2822', accent: '#5fc59a', accentFg: '#0a1710' },
      radius: 'round', shadow: 'soft',
      pattern: { type: 'dots', color: 'muted', opacity: 0.16, scale: 1 },
      motion: { enter: 'rise' },
    },
    {
      format: FORMAT, id: 'midnight', name: { en: 'Midnight' }, author: 'OnDemand for X', license: 'MIT', mode: 'dark',
      dark: { bg: '#0b1224', fg: '#e8ecf8', muted: '#9aa6c8', border: '#27325a', soft: '#141d3a', accent: '#86a8ff', accentFg: '#08101f' },
      radius: 'soft', shadow: 'strong',
      pattern: { type: 'stars', color: 'accent', opacity: 0.15, scale: 1 },
      motion: { enter: 'rise' },
    },
    {
      format: FORMAT, id: 'sand', name: { en: 'Sand' }, author: 'OnDemand for X', license: 'MIT', mode: 'auto',
      light: { bg: '#f1e6cf', fg: '#2b2116', muted: '#66543c', border: '#d8c7a1', soft: '#e6d8b6', accent: '#0e6b6b', accentFg: '#ffffff' },
      dark: { bg: '#221b13', fg: '#f2e6cc', muted: '#bba885', border: '#3f3425', soft: '#2c2318', accent: '#4cc7b9', accentFg: '#08201d' },
      radius: 'round', shadow: 'soft',
      pattern: { type: 'waves', color: 'muted', opacity: 0.09, scale: 1.4 },
      scene: { type: 'buddy', color: 'accent', speed: 1 },
      motion: { enter: 'pop' },
    },
    {
      format: FORMAT, id: 'neon', name: { en: 'Neon' }, author: 'OnDemand for X', license: 'MIT', mode: 'dark',
      dark: { bg: '#0e0718', fg: '#f6ecff', muted: '#b49bd6', border: '#43246b', soft: '#1b0f2e', accent: '#ff3fa0', accentFg: '#1a0016' },
      radius: 'soft', shadow: 'glow',
      pattern: { type: 'grid', color: '#7a3cff', opacity: 0.26, scale: 1 },
      scene: { type: 'burst', color: '#27e4ff', speed: 1 },
      motion: { enter: 'pop' },
    },
    {
      format: FORMAT, id: 'paper', name: { en: 'Paper' }, author: 'OnDemand for X', license: 'MIT', mode: 'light',
      light: { bg: '#fdfdfb', fg: '#16233a', muted: '#4b5a73', border: '#16233a', soft: '#eaeef5', accent: '#c92a2a', accentFg: '#ffffff' },
      radius: 'sharp', shadow: 'hard',
      pattern: { type: 'grid', color: '#5b86d6', opacity: 0.22, scale: 1 },
      motion: { enter: 'rise' },
    },
    {
      format: FORMAT, id: 'hourglass', name: { en: 'Hourglass' }, author: 'OnDemand for X', license: 'MIT', mode: 'auto',
      light: { bg: '#f4f6f9', fg: '#121317', muted: '#566170', border: '#d8dde5', soft: '#e7ebf0', accent: '#006a9b', accentFg: '#ffffff' },
      dark: { bg: '#121317', fg: '#f2f5f9', muted: '#98a2b0', border: '#2b2f39', soft: '#1c1f26', accent: '#00a6eb', accentFg: '#04131c' },
      radius: 'soft', shadow: 'soft',
      scene: { type: 'hourglass', color: 'accent', speed: 1 },
      motion: { enter: 'pop' },
    },
  ];

  const BUILTIN = [];
  const rejected = [];                       // a built-in that fails its own rules is never offered (the tests assert this stays empty)
  for (const src of BUILTIN_SOURCES) {
    try {
      const r = validate(src, { strict: true });
      if (r.ok) BUILTIN.push(deepFreeze({ ...r.theme, builtin: true }));
      else rejected.push({ id: src.id, errors: r.errors });
    } catch (e) { rejected.push({ id: src && src.id, errors: [String(e && e.message)] }); }
  }

  const byId = new Map(BUILTIN.map((t) => [t.id, t]));

  const api = {
    FORMAT, DEFAULT_ID, COLOR_KEYS, MODES, RADII, SHADOWS, PATTERNS, SCENES, ENTERS, COLOR_REFS, VAR_NAMES, MUST, SHOULD,
    MAX_CUSTOM, CODE_MAX, NAME_MAX,
    validate, resolve, paletteOf, enterFrames, nameOf, contrast, parseColor, hoverOf, warnOn, rejected,
    readability, parseCode, exportCode, uniqueId, slug, cleanName, copyName, loadCustom, draftOf, themeOf, toHex,
    list: () => BUILTIN.slice(),
    ids: () => BUILTIN.map((t) => t.id),
    get: (id) => byId.get(id) || null,
  };

  if (typeof module === 'object' && module && module.exports) module.exports = api;
  else globalThis.__xodThemes = api;
})();
