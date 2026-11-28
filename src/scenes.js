/*
 * OnDemand for X — background patterns and animated scenes for the themes (see themes.js)
 *
 * Everything here is drawn with DOM calls (inline SVG and plain elements): no markup strings, no images, no links, so
 * it is not touched by the page's content security policy. The movement itself is in content.css (it only ever moves
 * `transform` and `opacity`, and stops when the system asks for less motion); this file only builds the shapes.
 *
 *   pattern({ type, color, opacity, scale })  -> an <svg> that fills its parent, or null
 *   scene({ type, color, speed })             -> { el, place, pointer? } or null
 *       place: "top" (above the title), "peek" (sits on the top edge of the panel), "overlay" (centred on the panel)
 *       pointer(x, y): the scene looks at that point of the window (only the buddy does)
 */
(() => {
  'use strict';

  const NS = 'http://www.w3.org/2000/svg';

  function el(tag, attrs, ...kids) {
    const node = document.createElementNS(NS, tag);
    if (attrs) for (const k of Object.keys(attrs)) node.setAttribute(k, String(attrs[k]));
    for (const kid of kids) node.append(kid);
    return node;
  }

  function box(tag, cls) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    return node;
  }

  /* ───────────────────────────── patterns ───────────────────────────── */

  const dot = (cx, cy, r, c) => el('circle', { cx, cy, r, fill: c });
  const star = (cx, cy, r, c) => el('path', {
    d: `M${cx} ${cy - r}Q${cx} ${cy} ${cx + r} ${cy}Q${cx} ${cy} ${cx} ${cy + r}Q${cx} ${cy} ${cx - r} ${cy}Q${cx} ${cy} ${cx} ${cy - r}Z`, fill: c,
  });
  const line = (d, c, w) => el('path', { d, fill: 'none', stroke: c, 'stroke-width': w, 'stroke-linecap': 'round' });

  // one tile of each pattern, in its own units (the theme's "scale" enlarges or shrinks the whole tile)
  const TILES = {
    dots: { w: 14, h: 14, draw: (c) => [dot(3.5, 3.5, 1.3, c), dot(10.5, 10.5, 1.3, c)] },
    grid: { w: 20, h: 20, draw: (c) => [line('M20 0H0V20', c, 1)] },
    stripes: { w: 10, h: 10, rot: 45, draw: (c) => [el('rect', { width: 10, height: 2.4, fill: c })] },
    waves: { w: 36, h: 14, draw: (c) => [line('M0 7Q9 0 18 7T36 7', c, 1.4)] },
    stars: { w: 34, h: 34, draw: (c) => [star(9, 9, 5, c), star(26, 25, 3.5, c), dot(27, 8, 1, c), dot(6, 27, 0.9, c)] },
    plus: { w: 22, h: 22, draw: (c) => [line('M11 8v6M8 11h6', c, 1.4)] },
  };

  let seq = 0;

  function pattern(def) {
    const tile = def && TILES[def.type];
    if (!tile) return null;
    const id = `xod-pat-${++seq}`;
    const s = def.scale || 1;
    const pat = el('pattern', { id, width: tile.w * s, height: tile.h * s, patternUnits: 'userSpaceOnUse' });
    if (tile.rot) pat.setAttribute('patternTransform', `rotate(${tile.rot})`);
    pat.append(el('g', { transform: `scale(${s})`, opacity: def.opacity }, ...tile.draw(def.color)));
    return el('svg', { class: 'xod-pattern', width: '100%', height: '100%', 'aria-hidden': 'true', focusable: 'false' },
      el('defs', null, pat), el('rect', { width: '100%', height: '100%', fill: `url(#${id})` }));
  }

  /* ───────────────────────────── scenes ───────────────────────────── */

  // An hourglass above the title: it turns over when the panel appears, the sand runs down while you wait, it wobbles
  // when the pointer is on the button and spins while the next batch loads.
  function hourglass() {
    const host = box('div');
    host.append(el('svg', { class: 'xod-hg', viewBox: '0 0 48 48', width: 44, height: 44, 'aria-hidden': 'true', focusable: 'false' },
      el('g', { class: 'xod-hg-wob' },
        el('g', { class: 'xod-hg-flip' },
          el('path', { class: 'xod-hg-sand xod-hg-top', d: 'M14.6 9H33.4C33 15.5 27.5 18.8 24 22.4C20.5 18.8 15 15.5 14.6 9Z' }),
          el('path', { class: 'xod-hg-sand xod-hg-bot', d: 'M14.6 39H33.4C32.6 34.5 27.6 32.5 24 29C20.4 32.5 15.4 34.5 14.6 39Z' }),
          el('path', { class: 'xod-hg-thread', d: 'M24 22.4V38' }),
          el('path', { class: 'xod-hg-glass', d: 'M12.5 7.5C12.5 17 22 19.5 24 24C22 28.5 12.5 31 12.5 40.5M35.5 7.5C35.5 17 26 19.5 24 24C26 28.5 35.5 31 35.5 40.5' }),
          el('rect', { class: 'xod-hg-cap', x: 8, y: 3, width: 32, height: 4.5, rx: 2.2 }),
          el('rect', { class: 'xod-hg-cap', x: 8, y: 40.5, width: 32, height: 4.5, rx: 2.2 })))));
    return { el: host, place: 'top' };
  }

  // A little round creature that looks over the top edge of the panel: it rises when the panel appears, its eyes follow
  // the pointer, it blinks, hops when the pointer is on the button and jumps when the next batch is asked for.
  function buddy() {
    const host = box('div');
    const eye = (cx) => [
      el('ellipse', { class: 'xod-bd-eye', cx, cy: 29, rx: 6, ry: 7 }),
    ];
    const lid = (cx) => el('ellipse', { class: 'xod-bd-lid', cx, cy: 29, rx: 6.5, ry: 7.5 });
    host.append(el('svg', { class: 'xod-bd', viewBox: '0 0 64 52', width: 64, height: 52, 'aria-hidden': 'true', focusable: 'false' },
      el('g', { class: 'xod-bd-rise' },
        el('g', { class: 'xod-bd-hop' },
          el('g', { class: 'xod-bd-ant' }, el('path', { class: 'xod-bd-stem', d: 'M32 12V6' }), el('circle', { class: 'xod-bd-skin', cx: 32, cy: 4.5, r: 3 })),
          el('path', { class: 'xod-bd-skin', d: 'M6 52V31C6 18 17 10 32 10C47 10 58 18 58 31V52Z' }),
          el('ellipse', { class: 'xod-bd-cheek', cx: 14.5, cy: 37, rx: 3.6, ry: 2.2 }),
          el('ellipse', { class: 'xod-bd-cheek', cx: 49.5, cy: 37, rx: 3.6, ry: 2.2 }),
          ...eye(23), ...eye(41),
          el('g', { class: 'xod-bd-gaze' }, el('circle', { class: 'xod-bd-pupil', cx: 23, cy: 30, r: 3 }), el('circle', { class: 'xod-bd-pupil', cx: 41, cy: 30, r: 3 })),
          lid(23), lid(41),
          el('path', { class: 'xod-bd-mouth', d: 'M28 40Q32 44.5 36 40' })))));
    return {
      el: host,
      place: 'peek',
      pointer(x, y) {
        const r = host.getBoundingClientRect();
        if (!r.width) return;
        const dx = x - (r.left + r.width / 2);
        const dy = y - (r.top + r.height * 0.6);
        const d = Math.hypot(dx, dy) || 1;
        const k = Math.min(1, d / 140);                           // looks straight at a close pointer, a little less far away
        host.style.setProperty('--lx', ((dx / d) * k * 2.6).toFixed(2));
        host.style.setProperty('--ly', ((dy / d) * k * 2.2).toFixed(2));
      },
    };
  }

  // Confetti thrown out of the middle of the panel when it appears and when the next batch is asked for.
  function burst() {
    const host = box('div');
    const n = 16;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 + (i % 2 ? 0.17 : 0);
      const d = 120 + (i % 4) * 34;
      const p = box('span', `xod-bp xod-bp-${i % 4}`);
      p.style.setProperty('--dx', `${Math.round(Math.cos(a) * d)}px`);
      p.style.setProperty('--dy', `${Math.round(Math.sin(a) * d * 0.5 - 30)}px`);
      p.style.setProperty('--rot', `${(i * 71) % 360}deg`);
      p.style.setProperty('--dl', `${(i % 5) * 34}ms`);
      host.append(p);
    }
    return { el: host, place: 'overlay' };
  }

  const SCENES = { hourglass, buddy, burst };

  function scene(def) {
    const make = def && SCENES[def.type];
    if (!make) return null;
    const built = make();
    built.el.classList.add('xod-scene', `xod-scene-${def.type}`);
    built.el.setAttribute('aria-hidden', 'true');
    built.el.setAttribute('data-place', built.place);
    built.el.style.setProperty('--xod-scene-color', def.color);
    return built;
  }

  const api = { pattern, scene, PATTERN_TYPES: Object.keys(TILES), SCENE_TYPES: Object.keys(SCENES) };

  if (typeof module === 'object' && module && module.exports) module.exports = api;
  else globalThis.__xodScenes = api;
})();
