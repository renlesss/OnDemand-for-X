# Themes

A theme changes how the extension's **own** interface looks: the small status chip, the "Batch finished" panel and the settings sheet. It never touches X's page, and it cannot move, resize, hide or add anything to it.

Pick one in the settings sheet (the sliders button, or *Settings* on the panel), under **Theme**. The choice is kept on your device, with the other two settings. The default theme looks exactly as the extension always did. You can also make your own, or import one somebody sent you or one from the [gallery](../themes/README.md): see [Your own themes](#your-own-themes).

## The themes that ship with the extension

| Id | Looks like | Follows X's light / dim / dark? |
|---|---|---|
| `default` | the plain look the extension always had | yes |
| `calm` | soft greens, very round corners, a quiet dot pattern | yes |
| `midnight` | deep blue, a little starfield, a strong shadow | no, always dark |
| `sand` | warm paper and teal; a small creature looks over the panel's edge, follows your pointer with its eyes, blinks and hops | yes |
| `neon` | dark violet with a magenta button, a glowing edge and a grid; confetti when the panel appears | no, always dark |
| `paper` | a squared notebook page, sharp corners, a hard shadow, a red pen button | no, always light |
| `hourglass` | the project's colours; an hourglass above the title that turns over when the panel appears and runs while you wait | yes |

All of them keep the text easy to read: the checks below are part of the test suite, and a built-in theme that fails them is not offered.

## Your own themes

Under the picker there are three buttons: **Customize**, **Import** and **Export**. Your themes are listed after the built-in ones, can be chosen like them, and are kept on your device only (up to 12).

### Import

Paste a theme code or choose a `.json` file. The code is checked by **the same checker** as the built-in themes (see below) and refused, with the reason, if it is too long (16,000 characters; a file of more than 64 KB is not even read), is not JSON, is not a valid theme, or is hard to read. Nothing is kept when it is refused, and the panel stays open for another try. A theme that is accepted is chosen at once. If its `id` or its name is already taken, it gets a free one (`my-theme-2`, *My theme 2*): importing never replaces a theme.

### Export

*Export* shows the code of the chosen theme, which can be copied or saved as `<id>.json`. Importing that code again gives a theme that looks exactly the same. (The code holds the theme only: nothing of yours, no settings.)

### The editor

*Customize* opens a copy of the chosen theme (or one of your own, to change it in place). It has the name, the mode, the seven colours (a colour picker and a `#hex` field each; with the mode *auto* there is a light and a dark palette, shown one at a time), the corners, the shadow, the pattern, the scene and how the panel appears. At the top a **preview** shows the "Batch finished" panel as the theme would paint it, pattern and scene included, and it changes with every keystroke. (Only the preview changes: the real interface changes when you press *Save*.)

- **A theme that is hard to read cannot be saved.** The list under the colours shows every pair that fails, with its contrast ratio, using the same table as below; *Save* is off until the list is empty.
- *Save* keeps the theme and chooses it. *Save as new* (for one of your own) keeps a copy; *Delete* needs two presses (the question is taken back after a few seconds or when you change anything); *Cancel* keeps nothing.
- Closing the settings sheet does not lose the working copy.
- The editor does not show the strength and size of the pattern or the speed of the scene: they keep the values of the theme you started from. To change them, export the theme, edit the code and import it.
- Everything is typed text and choices; the editor adds no code, no URL and no image to a theme.

### Where they are kept

In the browser's extension storage on your device (`storage.local`, under the key `xod-themes`), next to the settings: not synced, not sent anywhere, removed with the extension. Every theme is checked again each time it is read, so a damaged or edited value is cleaned (a bad entry is dropped, a list longer than 12 is cut) and never breaks the interface. If the browser has no room left, the person is told and nothing changes. Other tabs that are open on X follow at once: a theme made, changed or deleted in one tab shows in the others.

## The format (version 1)

A theme is plain data (JSON). There is no code in it, no URL, no image and no CSS text.

```json
{
  "format": 1,
  "id": "my-theme",
  "name": "My theme",
  "author": "Someone",
  "license": "MIT",
  "mode": "auto",
  "light": { "bg": "#ffffff", "fg": "#111111", "muted": "#555555", "border": "#cccccc", "soft": "#eeeeee", "accent": "#0a5fd0", "accentFg": "#ffffff" },
  "dark":  { "bg": "#101010", "fg": "#f5f5f5", "muted": "#a0a0a0", "border": "#333333", "soft": "#1c1c1c", "accent": "#6cb0ff", "accentFg": "#001428" },
  "radius": "round",
  "shadow": "glow",
  "pattern": { "type": "dots", "color": "muted", "opacity": 0.1, "scale": 1 },
  "scene": { "type": "burst", "color": "accent", "speed": 1 },
  "motion": { "enter": "pop" }
}
```

| Field | Required | What it is |
|---|---|---|
| `format` | yes | `1` |
| `id` | yes | lowercase letters, digits and dashes, 1 to 32 characters, starting with a letter or a digit |
| `name` | yes | plain text of 1 to 28 characters, or an object of such texts by language code (`{ "en": "Calm", "ar": "هادئ" }`) |
| `author`, `license` | no (yes for a theme in [`themes/`](../themes/README.md)) | plain text, up to 40 and 24 characters |
| `mode` | yes | `auto` follows X's own light, dim and dark (both palettes are needed); `light` or `dark` always uses that palette |
| `light`, `dark` | by `mode` | the seven colours below |
| `radius` | no (`soft`) | corner shape: `soft` (as the default look), `round`, `sharp` |
| `shadow` | no (`soft`) | `soft`, `strong`, `glow` (in the accent colour), `hard` (a solid offset in the border colour), `none` |
| `pattern` | no | a repeating drawing behind the panel's content: `type` is `dots`, `grid`, `stripes`, `waves`, `stars` or `plus`; `color` is `fg`, `muted`, `accent`, `border` or `#rrggbb` (default `muted`); `opacity` 0.04 to 0.3 (default 0.14); `scale` 0.5 to 3 (default 1) |
| `scene` | no | one animated drawing: `type` is `hourglass`, `buddy` or `burst`; `color` as for the pattern (default `accent`); `speed` 0.5 to 2 (default 1) |
| `motion` | no | `enter`: how the panel appears: `none` (default), `rise`, `pop`, `drop`, `fade` |

The seven colours, each written `#rgb` or `#rrggbb`:

| Colour | Used for |
|---|---|
| `bg` | the background of the chip, the panel and the settings sheet |
| `fg` | the main text and the settings icon |
| `muted` | the hint, the links and other secondary text |
| `border` | outlines |
| `soft` | the small buttons: the settings button of the chip and the close button of the sheet, and the diagnostics box and its buttons |
| `accent` | the main button |
| `accentFg` | the label of the main button |

### The scenes

| Scene | Where | What it does |
|---|---|---|
| `hourglass` | above the title | turns over when the panel appears, the sand runs for about ten seconds, it wobbles while the pointer is on the button and spins while the next batch loads |
| `buddy` | on the panel's top edge | rises when the panel appears, blinks, its eyes follow the pointer (only while the panel is on screen), hops while the pointer is on the button and jumps while the next batch loads |
| `burst` | over the panel | throws confetti when the panel appears and when the next batch is asked for |

Scenes are drawn by the extension itself (a built-in library); a theme only chooses one and its colour and speed. A new scene is a code change and goes through review like any other code.

### Readability

A theme whose text would be hard to read is refused. The numbers are WCAG contrast ratios, checked for every palette the theme can show, and also for the text on the background mixed with the pattern at its full strength.

| Pair | Refused below | Warned below |
|---|---|---|
| `fg` on `bg` | 4.5 | |
| `muted` on `bg` | 3.5 | 4.5 |
| `fg` on `soft` | 3.5 | |
| `accentFg` on `accent` | 3 | 4.5 |
| `accent` against `bg` | 1.5 | 3 |

(The label of the default blue button reaches exactly 3.0, which is why that limit is not higher, and why the `default` theme is the one built-in theme that has warnings.) Every other theme that ships with the extension must have none.

The red of the chip's warning text (shown when the page hook is missing or silent) is not part of a theme: the extension takes the project's red and moves it just far enough, darker on a light background and lighter on a dark one, to reach 4.5 on the theme's background. The button's colour under the pointer is derived the same way and always moves away from the label's colour, so the label never gets harder to read.

## What a theme can and cannot do

- **It cannot run code, load anything or reach X's page.** The checker first copies what it is given into plain data (every field is read exactly once, so a getter or a proxy cannot answer differently after the check; at most 600 values and 5 levels), then builds a new object out of the known fields only and drops everything else; a colour is a `#hex` value and nothing else, so there is no way to smuggle in a URL, a script, a font or a piece of CSS. Names and authors cannot contain markup, control characters or the invisible characters that hide or reorder text (direction marks, zero-width spaces, soft hyphens, blank fillers); only the two joiners that some scripts and emoji need are allowed.
- **An imported theme has no more power than a built-in one.** It goes through the same checker when it is imported and again every time it is read from storage, and only the checked, known fields are ever painted: an address or a script written into a code is thrown away, and a name is shown as plain text (never as a link or markup).
- **It cannot move or resize anything.** It sets colours, corner shapes, a shadow, a pattern, one scene and one entrance motion. The tests compare the chip, the button and the panel's edges across all themes and fail if any of them shifts by a pixel. Scenes sit above or on the edge of the panel and never push the button.
- **It paints through the style object** (`element.style.setProperty` on the extension's own root), not by adding a style sheet or a style attribute, so no page policy can block it. The packaged builds are tested on a page that allows only scripts and styles with its own nonce.
- **It respects "reduce motion".** When the system asks for less motion, nothing moves: no entrance, no scene animation.
- **Nothing runs while the panel is hidden.** The scenes move only while the panel is on screen, and only through `transform` and `opacity`. The pointer is followed only while the panel is on screen, at most once per frame, and moving it does not wake the extension's update loop.
- **It fails open.** An unknown or damaged saved theme is the default theme. If painting a theme throws, the interface goes back to the default look and keeps working. If the theme files are missing from a build, the interface works without the picker.

## Sharing a theme

Themes that people made live in [`themes/`](../themes/README.md) and are shown in the [gallery](https://renlesss.github.io/OnDemand-for-X/#themes): one `.json` file each, in the format above with `author` and `license` (`MIT` or `CC0-1.0`) filled in. [CONTRIBUTING.md](../CONTRIBUTING.md#share-a-theme) says how to send one and what is checked: the strict mode of `validate` below, with no warnings allowed. A theme in `themes/` is not part of the extension: nobody gets it until they import it, and importing it gives it no more power than any other theme.

## Adding a theme to the extension

To use a theme yourself you do not need any of this: [import it](#import). To ship one **with** the extension, it becomes part of the code:

1. Add the theme to `BUILTIN_SOURCES` in `src/themes.js`. It is checked in strict mode when the file loads; a theme that fails is not offered, and the test suite fails.
2. Add a `theme_<id>` text with its name to **every** file in `locales/` (the locale check fails otherwise).
3. Run `npm run check`.

`validate(theme, { strict })` in `src/themes.js` returns `{ ok, errors, warnings, theme }`. The file has no dependency on a browser, so the same checker runs in Node. Strict mode also names unknown fields; the extension itself just ignores them.
