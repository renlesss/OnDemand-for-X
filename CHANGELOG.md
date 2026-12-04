# Changelog

All notable changes. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
- **A theme gallery.** The new `themes/` folder holds five more themes you can import (Sunset, Ocean, Mono, Cherry and Terminal, under MIT), and the website, in English and in Arabic, has a new *Themes* section with a picture of every theme, the seven built-in ones too, in X's light and dark. Each theme you can import has a *Copy code* button (its code is already in the page, so pressing it loads nothing; without JavaScript there is a download link instead). The same list is in [themes/README.md](themes/README.md). The pictures are drawn by the real extension on the simulated X page (`npm run themes:images`) and the pages are made from the files (`npm run themes:write`). The extension itself is unchanged: a theme is imported with the *Import* button, as before.
- **Share a theme.** Anyone can add a theme with a pull request that adds one file to `themes/`, or with the new *Share a theme* issue form; the steps are in [CONTRIBUTING.md](CONTRIBUTING.md#share-a-theme). `npm run check` now runs `npm run check:themes`, which refuses a theme that has an error or a warning, a file that is not named after its `id`, no author, a licence other than MIT or CC0-1.0, an `id` or a name that is already taken, a name or an author that is a web address, and a file of more than 16,000 characters.
- Seven tests for the gallery: each rule of the checker (every refusal, and a good file), the checker as the CI runs it, the pages (repeatable, every text escaped, nothing else in the page changed), the *Copy code* buttons in a real browser (with and without the clipboard API, without JavaScript, in both languages), and that every shared theme imports in the extension exactly as it is.

### Changed
- Both READMEs, `docs/THEMES.md` and the pull request template point to the gallery and to how to share a theme.

## [1.0.0] — 2026-11-30

The first stable release. The extension itself is the same as in 0.9.8; what changes is how the project describes it.

### Changed
- **First stable release.** The Release workflow publishes `1.0.0` as the *latest* release, without the pre-release note that the `0.x` versions carry.
- **Status.** Both READMEs and the website no longer call the extension a beta. They now say that it works on desktop and on a phone, in Chromium browsers (Chrome, Edge, Brave, Lemur) and in Firefox, as confirmed by the author. What is still not confirmed is written there too: a very long wait (an hour or more) with the panel open, where a failed release shows *load failed* and X's own Retry goes straight through.
- The ten-minute test in [docs/BETA-TESTING.md](docs/BETA-TESTING.md) stays for anyone who wants to help; its list of unverified things is now shorter.
- Store texts for the first update since 0.9.1: `notes-1-0-0-en` and `notes-1-0-0-ar` in `store/listing.md`, and the steps in `store/edge.md` and `store/firefox.md`.
- README: the *Languages* paragraph had an unclosed `**` that showed as plain asterisks; fixed.

## [0.9.8] — 2026-11-28

### Added
- **Themes.** A new *Theme* setting in the settings sheet, with seven built-in looks: `default` (unchanged), `calm`, `midnight`, `sand`, `neon`, `paper` and `hourglass`. A theme changes only the extension's own interface (the chip, the "Batch finished" panel, the settings sheet): colours (following X's light, dim and dark where the theme says so), corner shapes, shadows, a background pattern, one animated scene (an hourglass that turns over and runs, a small creature whose eyes follow the pointer, confetti) and how the panel appears. A theme only paints: it cannot move or resize anything, load anything or run code; "reduce motion" switches all motion off; an unknown or failing theme shows the default look. The format and its readability rules are in [docs/THEMES.md](docs/THEMES.md). The picker works with the arrow keys. The new texts are in all 14 languages.
- **Your own themes.** Under the theme picker there are now *Customize*, *Import* and *Export*. The editor starts from any theme and has the name, the mode, the seven colours (colour picker and `#hex` field), the corners, the shadow, the pattern, the scene and how the panel appears, with a live preview of the "Batch finished" panel and a list of what is hard to read; a theme that is hard to read cannot be saved. Import takes pasted text or a `.json` file (at most 16,000 characters), checks it with the same checker as the built-in themes and refuses it with the reason; export copies the code or saves it as a file, and the code imports again as a theme that looks the same. Up to 12 own themes, kept on the device in the extension storage under their own key and shown in other open tabs at once; if the browser has no room, nothing changes and the person is told. The new texts are in all 14 languages. The format, the editor and the limits are in [docs/THEMES.md](docs/THEMES.md); [PRIVACY.md](PRIVACY.md) lists what is stored.
- Eleven browser tests and six logic tests for them: every refusal of an import, export and import again, the editor (fields, live preview, readability, save, save as new, delete, cancel), the limit of 12, a full storage, other tabs, damaged and hostile stored lists, slow storage, hostile codes (no request leaves the page and nothing is created), 320 px phones in every language, left to right and right to left, the keyboard focus never hidden behind the sticky bar, and the packaged build under the strict page policy with the real extension storage.
- Eighteen automated tests for the themes: the checker (bad colours, markup, unreadable text, invisible and direction-changing characters, odd keys, input that answers differently each time it is read, input that is too big), that the default theme changes nothing, the colours of every theme in X's light, dim and dark (the red of the chip's warning included), that no theme moves the chip, the button or the panel's edges, the room under the last post, X's own dialogs, the picker and its keys, damaged saved values, motion and "reduce motion", the drawn shapes, the pointer, right-to-left, missing files, and 320 px phones in every language. The packaged builds are now also tested on a page that allows only styles with its own nonce.
- A project website in English and Arabic (`index.html` and `ar/`), served by GitHub Pages: a working miniature timeline you can try, the install steps, what has and has not been tested, and a short FAQ. It loads nothing from other sites.

### Changed
- The privacy policy, the website and the store texts now say what is stored: three settings (on or off, language, theme) and the themes you make or import yourself. No new permission: still only `storage`, plus access to x.com and twitter.com.
- The room kept free under the last post follows the real height of the "Batch finished" panel: still 300 px, more only when the panel is taller (a long translation on a very narrow screen, or a theme that adds an hourglass or a creature).
- New icon: three horizontal bars (the feed) and a small hourglass (the next batch waits for you) on a dark tile. The 16, 32 and 48 px versions are drawn pixel by pixel and the corners are transparent. The store logo, the two promotional tiles and the GitHub social preview were redrawn with it.
- The made-up posts in the screenshots, the animations and the website demo are new and English only (no real accounts or posts). Those images were regenerated.

### Fixed
- Saved settings that arrive late are shown. If the browser answered the request for the saved settings (language, on/off, theme) only after the interface had been drawn, for example on a busy device, the interface kept showing the defaults until the next change. It now redraws as soon as the answer comes. A test with deliberately slow storage covers it.

## [0.9.1] — 2026-11-07

First public beta. Changes made after an independent review of 0.9.0 (the review build, never published). Eight new automated tests cover the safety items.

### Safety (fail-open)
- If the extension's interface stops answering while a request is parked (the extension was updated or switched off with the page open), the hook releases that request after about 15 seconds and parks nothing more until the interface speaks again. Before, it stayed parked until the page was reloaded. A hook that has never heard from an interface parks nothing at all.
- A released request that never ends (stuck connection, or X re-opens the `XMLHttpRequest` object) no longer blocks the button for good: 90 seconds at most, and a re-open ends it at once.
- If the tab strip's order is not what the extension assumes, a parked request still gets its panel and button (it belongs to the tab that was selected when X parked it).
- Forged or damaged messages from the page can no longer break the interface or the diagnostics.
- An `XMLHttpRequest` object that X re-uses no longer collects a new set of listeners for every request.
- The interface does no work in a background tab.

### Wording and documents
- Removed claims the tests do not support: "no errors", "usually 20–40 posts", the Lemur install steps, "sends nothing extra", "byte-identical" zips.
- The privacy policy now says exactly what is read (timeline replies are scanned in memory for paging cursors; only the cursors and counters are kept) and what the diagnostics hold. The diagnostics hint no longer says "no personal data" in any language: it names the browser version and window size. The diagnostics' page line shows only `/home` or "(not the home page)".
- The documentation explains the one deliberate exception to "when in doubt, send it": a cursor the hook has never seen is held.
- Firefox notes: `data_collection_permissions` and the minimum version, and a smoke test before submitting.
- Translation fixes: Arabic, Turkish, Japanese, Indonesian, French.

## [0.9.0] — 2026-10-30

The build that went to the independent review. Never published; superseded by 0.9.1.

### What it is
- Holds back X's request for the *next page* of the Home timeline (both **For you** and **Following**) until you press **Load a new batch**. Nothing is hidden. Designed so that nothing reloads and X shows no error (confirmed on a simulated X).
- Chip showing the state; "batch finished" panel with the button; settings sheet; diagnostics you can copy.

### New in this release (compared with the private v2 it grew out of)
- The hook is now declared in the manifest as a page-world content script (Chromium and Firefox 128+), so no page policy can block it and it is in place before X's first script. Browsers that ignore that setting get the same file as a `<script>` tag (verified in Chromium with the setting removed).
- Fail-open safety valve: if the page structure the interface attaches to is missing for 6 seconds while a request is parked, the request is released and parking pauses until the structure returns.
- Tab detection: pinned lists (a third tab) are left alone; unfamiliar markup and phone layouts without a readable tab strip fall back to "any parked request counts".
- Diagnostics now say how the hook arrived and describe the page structure (counts only).
- Interface in 14 languages with a picker: Arabic, German, English, Spanish, French, Indonesian, Japanese, Korean, Portuguese (Brazil), Russian, Thai, Turkish, Simplified and Traditional Chinese. *Auto* follows the language X is shown in, then the browser's (`zh-Hant`, `zh-HK` and `zh-TW` get Traditional Chinese; other `zh` Simplified; `pt-PT` gets the Brazilian texts; the old code `in` is read as Indonesian).
- Packages for Chromium browsers (Chrome, Edge, Brave, Lemur …) and Firefox 128+ (desktop and Android), plus a source package; deterministic build with a manifest and forbidden-API check.

### Known limits
- Not yet confirmed on real X in every browser: see the status table in the README.
- Every language except English and Arabic was drafted with AI assistance and is waiting for a native-speaker review.
