# 40. The Agent greeting in the landing's type (2026-12-15)

The owner's request after 1.4.4, with a screenshot of the Agent's empty chat in Dusk ("Hi Maya, / What should we work on?"): the greeting's font should be like the landing's.

nearzero.dev sets its headlines in Bricolage Grotesque, weight 600, tracking -0.045em, with the second half in soft blue (#7b9bff), upright. Dusk's greeting was Instrument Serif with an italic second line.

- **Dusk's Agent greeting** is now the landing's headline type: Bricolage Grotesque 600, tracking -0.045em, line height 1, balanced lines, centred, fluid from 30px to 46px with the box's width (smaller than the landing's hero, at the owner's request, so it sits as a greeting over the box); the second line in `accent-soft` (#7b9bff in Dusk, the landing's soft blue), upright.
- On phones it stays left-aligned over the box (21.10, B3-28).
- The font is self-hosted like the console's others (`@fontsource-variable/bricolage-grotesque` 5.3.2, the version the site uses, OFL-1.1, listed in THIRD_PARTY_NOTICES) and loads only on a page that draws it.
- Light and Dark keep their own size, alignment and grey second line. Since 50.17 their greeting and every page title use this font too.

## Acceptance

The browser check (e2e/round2-console.e2e.ts, "spec 40") opens the Agent in Dusk at 1440px and 375px and checks that the greeting is drawn in Bricolage Grotesque (the font loaded), weight 600, its second line upright in rgb(123, 155, 255), nothing overflowing, centred on the desktop and left-aligned on the phone. Screenshots in test-artifacts/40.
