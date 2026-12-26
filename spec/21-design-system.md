# 21. Design system

The console has one look in three themes. It must be rebuilt so that someone who knows today's console sees the same product: flat, dense, monochrome in Light and Dark, and a starry night with one blue accent in Dusk.

## 21.1 Principles

1. **Flat.** No shadows anywhere: not on menus, dialogs, toasts, the Agent's message box, cards or popovers. Separation comes from 1px lines.
2. **Small corners.** Every box, control, bubble, chip, toast and error uses a 6px radius ("rounded-md", 0.375rem). Only things that are meant to be round stay round: status dots, spinner rings, avatars, stars and the moon. No pills, no large radii. The one exception is listed in 21.5 (two Agent home elements in Dusk use 8px).
3. **Compact controls.** Buttons, inputs, selects, link-buttons, chips, bubbles, toasts and inline errors use 4px vertical and 8px horizontal padding ("px-2 py-1", 0.25rem by 0.5rem) and 12px text. Icon-only buttons may be square with no padding.
4. **Dense text.** Body copy inside dashboard pages is 12px on a 16px line. Headings keep their own sizes.
5. **One accent at most.** The accent is blue in every theme (21.11). Light and Dark are otherwise black, white and greys. No other hues except status colors (success green, running blue or amber, failure red) and the destructive red.
6. **Nothing grays out while loading.** The page being left stays at full brightness until the next one is ready (see 21.7).
7. **Every URL gets Copy and Visit.** Wherever the console shows a service address, a Copy button and a Visit button (opens in a new tab) sit beside it.
8. **No scrollbars.** No page, panel, menu, dialog, table, code block or terminal shows a scrollbar; each still scrolls by wheel, trackpad, touch and keyboard (owner's request, 2026-12-22).

## 21.2 Themes

| Behavior | Rule |
| --- | --- |
| Choices | Light, Dark, Dusk. |
| Where | The user menu shows a three-way radio group with a sun (Light), a moon (Dark) and a sunset (Dusk) icon. The chosen option is highlighted; in Dusk the highlight is blue. |
| Default | Anyone who has never picked a theme gets **Light** (owner's decision, 2026-11-27; Dusk and Dark stay one click away in the user menu). |
| Storage | The choice is kept in the browser, per browser. It is not part of the account. |
| No flash | The theme is applied before the first paint of every page, including pages swapped in by in-app navigation. |
| Public pages | Sign-in, registration, invitation, password and onboarding pages use the same theme as the dashboard: this browser's saved choice, else Light. The theme never changes between signing in, onboarding and the dashboard (owner's decision, 2026-11-27). |
| Layering | Dusk is built on Dark: every page that renders correctly in Dark must render correctly in Dusk, and Dusk only refines it. Terminals, charts and code editors treat Dark and Dusk as dark. |
| Fonts | Fonts used only by Dusk (Geist and Geist Mono, see 21.4) load only when Dusk is active. |

**Acceptance**
- A new browser opens the dashboard in Light with no flash of another theme.
- Picking Dusk, reloading and navigating between pages keeps Dusk; a second browser still opens in Light.
- A new browser shows sign-in, onboarding and the dashboard all in Light. After picking Dusk, the sign-in page is Dusk too. Signing in never changes the theme.
- A sweep of every dashboard route in Dark and in Dusk finds no large light surface and no text below a 2.6:1 contrast ratio.

## 21.3 Color tokens

Token names below are the 1.0 names; values are exact.

| Token | Light | Dark | Dusk |
| --- | --- | --- | --- |
| `page` (behind everything) | #f3f4f6 | #050506 | #050507 |
| `raised` (header, menus, dialogs) | #ffffff | #0a0a0c | #0c0b11 |
| `muted` (quiet fills) | #f7f7f8 | #141416 | #111017 |
| `hover` | #ececef | #1f1f23 | white at 6% |
| `line` | #eceef3 | #1f1f23 | white #fafaf9 at 12% |
| `line-strong` | #e5e7eb | #323238 | white at 20% |
| `card-line` | #eceef3 | #27272a | white at 12% |
| `grid-line` (shell hairlines, background grid) | #eceef3 | #2a2a2e | white at 8% |
| `surface` (content panels) | #ffffff | #0a0a0c | #08080b |
| `text` | #111827 | #fafafa | #fafaf9 |
| `text-dim` | #6b7280 | #a1a1aa | white at 66% |
| `text-faint` | #9ca3af | #71717a | white at 42% |
| `primary` (main button fill) | #3e64e6 | #3e64e6 | #3e64e6 |
| `primary-text` | #ffffff | #ffffff | #ffffff |
| `primary-hover` | #2f4fc4 | #4f74f0 | #4f74f0 |
| `composer` (Agent message box) | #ffffff | #18181b | rgba(10,10,12,0.82) |
| `code` (code block fill) | #f3f4f6 | #27272a | #13121a |
| `danger` | hsl(0 84% 50%) | hsl(0 84% 50%) | hsl(0 84% 50%) |

Accent and Dusk-only tokens (the accent row values are Dusk's; Light and Dark differ as 21.11 lists):

| Token | Value |
| --- | --- |
| `accent` | #3e64e6 |
| `accent-deep` | #2f4fc4 |
| `accent-light` | #5a80f8 |
| `accent-soft` (blue text on dark) | #7b9bff |
| `accent-tint` (active item fill) | rgba(62,100,230,0.16) |
| `glass` (sidebars, panels) | rgba(9,9,12,0.62) with 12px background blur |
| `cell` (grid cells) | rgba(9,9,12,0.88) |
| `focus` | rgba(123,155,255,0.6) |
| `selection` | rgba(62,100,230,0.4) with white text |
| `moonlight` | a 1px line, transparent → rgba(169,190,255,0.75) → transparent |

## 21.4 Typography

| Use | Light and Dark | Dusk |
| --- | --- | --- |
| Interface text | Geist (variable), falling back to the system UI stack | Geist, antialiased |
| Code, terminals, logs | System monospace | Geist Mono (variable) |
| Small print: sidebar section labels, uppercase eyebrows (DOMAIN, STATUS), session times, composer hint, live timers | Interface font | Geist Mono 11px; sidebar labels in `text-faint`. Since 1.4.9 no label is in capitals (51.5) |
| Page titles | The landing's headline font (50.17), Bricolage Grotesque 600, 16px | The same font, 22px, tracking -0.03em, line height 1.3 |
| Agent greeting (empty chat) | Interface font, two lines | The landing's headline type (spec 40): Bricolage Grotesque 600, fluid 30px to 46px, line height 1, tracking -0.045em, centered; the second line in `accent-soft`, upright |

Rule: the headline font is for titles only. Body and small text stay in Geist.

## 21.5 Components

**Buttons**
- All: 12px text, 4px by 8px padding, 6px corners, pointer cursor, 1px border.
- Since 2026-12-24 one button is used in every theme and on the website: see 21.16, which replaces the three lines below where they differ.
- Primary in Dusk is a **pixel button**: a vertical gradient from #6b8dff to #3d63e6, overlaid with a 3px grid of fine dots (0.75px white dots at 16%), a 1px #2c46a6 border, a 1px white highlight at 22% along the inside top, white text. Hover shifts the gradient lighter (#7b9bff to #4f74f0).
- Pixel glow (Dusk only): while the pointer is over a primary or outlined button, the dots within 30px of the pointer light up; a click sends a ripple out from the click point over 650ms. The glow is drawn as an overlay above the button and never changes the button's own markup. It also works on buttons inside open dialogs. It is off when the person asks for reduced motion and does no work when nothing is hovered.
- Outlined (ghost) buttons in Dusk: border white at 18%, fill white at 4% with a faint blue dot texture; the border warms to blue on hover.
- The Agent's send button stays blue but dimmed to 50% until there is something to send.
- Disabled buttons are visibly dimmed and take no clicks.

**Fields**: 1px `line` border, 6px corners, 4px by 8px padding, 12px text. Focus shows a visible ring; in Dusk the border and ring turn `focus` blue. Text areas size by their row count.

**Menus, popovers, dialogs**: `raised` fill, 1px `line` border, no shadow. In Dusk, dialogs and the user menu carry the `moonlight` line across the middle 72% of their top edge. Dialogs close on Escape and on a click on the backdrop, but never because their own content was re-rendered under the pointer.

**Toasts**: bottom right, up to 28rem wide (full width minus 2rem on phones), 1px border, no shadow.

**Navigation highlight**: the current sidebar item, tab and project menu item get a `hover`-strength fill in Light and Dark; in Dusk they get `accent-tint` with `accent-soft` text.

**Status pills**: small, 6px corners, a colored dot plus a word (for example Building, Active, Failed). Dark and Dusk have their own legible variants.

**Tables**: flat, hairline row separators, no elevation. On narrow screens wide tables scroll inside their own box and never widen the page.

**Icons**: line icons, 2px stroke, round caps and joins, 16px in navigation.

**Agent home in Dusk**
- The moon: a 60px to 120px disc near the top right (5% from the top, 4% from the right), lit from the upper left (#e9eeff to pale blue, fading out), with a soft blue glow; it floats 12px up and down over 9 seconds.
- The sunrise: a wide blue glow rising from below the bottom center (up to 1100px wide and 62% of the chat's height).
- Both show only while the chat is empty.
- The message box: `composer` glass with 10px blur, 8px corners, the `moonlight` line along its top, and a blue border on focus.
- The four starters are the same cards as in Light and Dark (21.12), made glass: a 3% white fill with a 10px blur and the hairline border; on hover a blue edge and a light blue tint. (The numbered grid was retired on 2026-12-14.)
- The person's question bubbles: blue at 12% with a hairline border. The Agent's mark is `accent-soft`.

## 21.6 Shell layout

- **Header row**: 42px tall, sticky, `raised` at 92% opacity with a light blur. Left: the phone menu button (below 1024px only), the organization switcher, then breadcrumbs for project and environment (with an environment switcher and a PRODUCTION badge on production). Right: the notifications bell and the account button (50.18).
- **Panels**: in Light and Dark the header, sidebar and content are separated by 1px hairlines in `grid-line`. Behind the shell a faint grid of `grid-line` lines is drawn, with cells from 160px to 250px wide and 104px to 176px tall, scaling with the window.
- **Dusk shell**: the grid is hidden. A star field covers the whole dashboard: 110 stars at fixed positions (the same sky on every page and every visit), 84% of them 1px and the rest 2px, white, each twinkling between 15% and 80% opacity over 5 seconds with a staggered start of up to 5 seconds. Panels are `glass` over the sky and separated by hairline borders. The header is black at 55% with a 12px blur and a bottom hairline. Stars stop twinkling and the moon stops floating under reduced motion.
- **Sidebar on ordinary pages** (Projects, Deployments, Tasks, Analytics, Servers, Domains, Settings): 17rem (272px) wide from 1024px up. Order: Agent, Projects, Deployments, Tasks, Analytics, then an "Infrastructure" group with Servers, Domains and Firewall, with Feedback, Documentation (https://nearzero.dev/docs) and the social icons at the bottom (50.18). Items the person has no permission for are hidden.
- **Agent page and a project's pages**: a secondary column beside the primary sidebar (the Agent's sessions, or the project's own menu). On every page the primary sidebar folds to a narrow icon rail and opens again (50.19), and stays exactly as the person left it: once they open or close it, that choice holds on every page, across visits, until they change it. It is rendered in that state on the first paint (no flicker). With no saved choice a project's pages start with it collapsed so the canvas gets the width.
- **Settings**: a settings sidebar of its own inside the content area (see the settings spec).
- **Account menu**: the person's name and email, the theme picker, Settings, Support (mailto:support@nearzero.dev) and Log out.

## 21.7 Motion and loading

- In-app navigation swaps page content without a full reload.
- While the next page loads, the current page stays exactly as it is, takes no clicks, and a 2px bar runs along the top of the window (to 85% over 2.4 seconds, then fills and fades). In Dusk the bar is a blue gradient; otherwise it is the `text` color.
- New content fades in over 180ms with a 4px rise.
- Loading placeholders stay invisible for their first 150ms, so fast pages never flash a spinner.
- Hovering, pressing or focusing a link starts fetching that page's data; a prefetched result is used once, lives 15 seconds, and is dropped after any change the person makes.
- A page that fails to load in 25 seconds shows a retry control instead of spinning forever.
- **Interface motion** (owner's request, 2026-11-27). Motion is short and quiet: transform and opacity only, ease-out, never a shadow, and never anything running while idle.
  - **Sidebar**: collapsing and expanding the primary sidebar (and the icon rail's expand) animates its width over 200ms. Its labels fade out first and back in last, and the content beside it follows smoothly with no jump. The Agent's sessions column and a project's menu column do the same when they open or close.
  - **Phone navigation sheet** and the Agent's sessions slide-over slide in from their edge over 220ms while the blur behind them fades in. Closing reverses it over 180ms.
  - **Menus and popovers** (user menu, workspace switcher, row menus, selects' lists, environment switcher): fade in with a 4px drop from their button over 140ms, and fade out over 100ms. The account menu grows from its corner over 200ms (50.18).
  - **Dialogs and sheets**: the backdrop fades over 160ms, and the panel fades in while scaling from 98% over 180ms. Closing takes 120ms.
  - **Toasts**: rise 8px and fade in over 180ms, and fade out over 140ms.
  - **Expandable parts** (the Agent's steps and folded results, collapsible sections, settings groups): open and close by animating their height over 180ms.
  - **Tabs**: the active tab's underline or highlight slides to the new tab over 180ms.
  - **Hover, press and focus**: color, background and border changes ease over 120ms. Pressing a button nudges it to 98% while held.
  - **Sidebar icons** (owner's request, spec 32.4): each main sidebar icon plays a short animation of its own parts while its link is under the pointer or has keyboard focus, and stops when the pointer or focus leaves. It plays once per hover or focus, in the open sidebar, the rail and the phone sheet alike, in every theme. Its parts move inside the icon's box (transform, opacity, and for the trend line its stroke being drawn), so the icon keeps its size and place and the row never moves. A pointer resting where a page or the phone sheet appears under it plays nothing until it moves, and focus given quietly after a click plays nothing.

    | Icon | Animation | Length |
    | --- | --- | --- |
    | Agent | its dot grid twinkles: bright dots dim and faint ones light, in a scattered order | 700ms |
    | Projects | the grid's squares pulse in turn, clockwise from the top left | 650ms |
    | Deployments | the rocket lifts toward its nose and settles while its trail fades | 640ms |
    | Tasks | the spinner turns once | 700ms |
    | Analytics | the trend line draws itself, then its arrowhead | 620ms |
    | Servers | the stacked circles bounce in turn, top first | 600ms |
    | Domains | the globe turns: its meridian narrows to its edge and back | 720ms |
  - **Shown in place**: whatever a page shows without loading (a field's error, a form's message, a notice, a panel or option a choice reveals, search results coming back, rows a filter brings back) fades in over 180ms with a 4px rise, like new content. An element that sits under a transform of its own only fades. Hiding is instant, so nothing lingers once it no longer applies. A page's first paint and a page swapped in by navigation never do this (the page has its own rise), and neither do parts that already move on their own (tab panels, dialogs, menus, toasts).
  - Every animation can be interrupted: reopening mid-close never jumps, and fast repeated clicks never queue up animations.
- Under reduced motion, every animation above is off (content just appears), the sidebar icons included.
- **Acceptance**: a test reads the computed transition and animation durations of the sidebar, the navigation sheet, a menu, a dialog, a toast, an Agent step and a tab strip, finds the durations above, and finds 0 for all of them under reduced motion. The sweep finds no console error and no shadow while any of them is mid-animation. For the sidebar icons, the same test hovers and keyboard-focuses each link in the open sidebar (Light), the rail (Dark) and the phone sheet (Dusk), finds its icon playing for 400 to 800ms with the icon's and row's boxes unchanged midway, finds it stopped once the pointer or focus leaves, and finds none playing under reduced motion.

## 21.8 Phone layout

Breakpoints: below 1024px is "tablet and phone", below 640px is "phone".

Below 1024px:
- No sidebar and no icon rail. The header's menu button opens one navigation sheet holding every link. It closes when the person navigates, including in-app navigation.
- A project's own menu (Overview, Services, Variables and so on) becomes one row of tabs above the content.
- Settings navigation becomes a sideways-scrolling row of links, with the current one scrolled into view.

Below 720px: the Agent's sessions list slides over the chat instead of sitting beside it, opened by a history icon.

Below 640px:
- The header never overflows a 375px screen. The brand name is hidden, the workspace name is capped (about 5.5rem when project crumbs show, 11rem otherwise), crumb names are capped at about 6.5rem with an ellipsis, and the PRODUCTION badge is hidden.
- The project canvas stacks: each service card full width, its domain card under it indented by 1rem; no connecting lines and no dragging, so a swipe scrolls the page.
- Toolbars that hold tabs and action buttons (a service page, Domains, Servers, Analytics) wrap: tabs on one line, buttons on the next.
- List pages (Projects, Tasks, Servers, Deployments): the search gets its own row, and the filters share the next row in equal widths. The main action button sits beside the page title.
- Menus open inside the screen (anchored so they never spill off the left or right edge).
- DNS records read as three lines: name, then type and value, then the copy buttons.

**Acceptance**: an automated sweep of every dashboard route at 375px, 390px, 768px and 1024px widths finds no horizontal page scroll, no clipped header, and no control narrower than its label.

## 21.9 Plain-HTTP constraints

A fresh install serves the console over plain HTTP on an IP address until a domain is set. Browsers treat that as an insecure context and hide some APIs. The console must work fully there.

| Not available on plain HTTP | Requirement |
| --- | --- |
| Random UUID generation in the browser | Generate IDs from the browser's random-bytes API, which is always available. |
| The browser's subtle crypto API | Never hash, sign or encrypt in the browser. Do it on the server. |
| The asynchronous clipboard API | Copy buttons try the clipboard API first, then fall back to selecting a hidden read-only text field and copying it. The fallback field must be placed inside an open modal dialog when one is open, because the rest of the page is inert. Copy only runs from a real click. If both fail, show "The browser refused to copy." |

Other rules:
- Session cookies are marked Secure only when the console is served over HTTPS. The same per-request rule holds for every cookie the console sets itself: the invitation link (its token and emailed proof), the "already shown this invitation" mark and flash messages (31a G1-13). Once a domain is set, the plain IP address redirects to the HTTPS address, because a Secure cookie cannot be set over HTTP.
- Sign-in, sign-up and invitation forms submit with POST. On load, the page removes any `password` or `code` value from its address bar, in case a submit happened before the page's script loaded.
- Automated tests run the console in a simulated insecure context (these three APIs removed) and fail on any direct use.

**Acceptance**: on a server reached at `http://<ip>:4321`, every Copy button works, every form that creates something works, and nothing logs an error about a missing browser API.

## 21.9b Brand files, tab icon and page metadata (owner's decision, 2026-11-27)

The Nearzero mark is the owner-supplied brand kit, kept in the repository as the console's public icon files: `favicon.svg`, `icon.svg` and `logo.svg` (a 3×3 dot grid on a dark rounded square), and `og.png` (1200×630). Use these files as they are. Never draw a substitute mark.

- **Tab icon on every page**, public pages included:
  - `<link rel="icon">` points at the mark's SVG;
  - `/favicon.ico` (16 and 32 px, made from the mark);
  - `/apple-touch-icon.png` (180 px, on an opaque background);
  - a web manifest (`/manifest.webmanifest`: name "Nearzero", 192 and 512 px PNG icons, background and theme colors from the Light tokens) linked from every page;
  - `<meta name="theme-color">` set to the current theme's `page` token, updated when the theme changes.
  - Every icon URL answers 200 with the right content type, through the router and directly on port 4321.
- **The mark in the interface**: wherever the shell or a public page shows the brand (sidebar and phone header brand, sign-in and onboarding headers if they show one, the Agent's mark when idle if it uses the brand), it is this mark, sized as the layout says.
- **Link previews**: public pages (sign-in, invitation acceptance, registration) carry `og:title`, `og:description` and `og:image` (`/og.png`, absolute URL from the console's address), plus `twitter:card` = `summary_large_image`. Dashboard pages carry none.
- **Titles and description**: every page's title is "<Page> · Nearzero" ("Nearzero" alone on the home), and every page has a one-sentence `<meta name="description">`.
- **Robots**: `/robots.txt` answers `User-agent: *` / `Disallow: /`, and every page carries `<meta name="robots" content="noindex, nofollow">`. A self-hosted console is never indexed.
- **Error pages**: 404 and 500 pages use the shell's theme and the mark, and give a way back ("Go to your projects", or "Sign in" when signed out).
- **Acceptance**: the sweep checks, on every page, the icon links, the manifest link, the title format, the description, robots meta and theme-color. A test fetches every icon URL and `/robots.txt` and checks status and content type.

## 21.9a Control padding wins over the visual reference (owner's decision, 2026-11-27)

Principle 3 (compact controls) applies everywhere. Where 21.10's visual reference shows larger controls, this rule wins.

- It covers every text field, password field, search box, select, text area, button and link styled as a button, on every page. That includes sign-in, registration, invitation acceptance, onboarding, every dialog and sheet, menus' trigger buttons, toolbars, tables, settings and the Agent (its message box included). Each one has exactly **4px vertical and 8px horizontal padding** (`px-2 py-1`).
- No height or minimum height may make a control taller than its padding, line height and 1px border give.
- Exceptions: icon-only buttons (square, no padding, per principle 3), and checkboxes, radio buttons, switches and sliders.
- Also allowed:
  - A select may have more right padding, to hold its drawn chevron.
  - The account button shows only the avatar, so it counts as icon-only.
  - A text area that grows with its text is as tall as its lines.
  - Color and file inputs are left out.
  - Round by the owner's request (spec 35.2): the Agent message box's "+", Deep research, Send and Stop, and the suggested follow-ups' pills. Their padding and height follow the rule above.
- Corners: every one of those controls has **6px corners** (`rounded-md`, 0.375rem) in every theme. No pill, circle or larger radius. Icon-only buttons too, unless they are status dots, which stay round.
- **No shadows**, as principle 1 says. No control, and no other element on any page, has a box shadow or drop-shadow filter in any theme or state (hover, focus, active, open). Focus is shown with an outline ring, not a shadow. Dusk's pixel glow and sunrise stay, because they are overlays and gradients, not shadows.
- **Hover tips** (owner's request, 2026-12-15: "get rid of them entirely"). The browser draws an element's title as its own tooltip, with a shadow, so the console draws titles itself: the same text in a flat bubble with a 1px line, under the element or above it, after a short rest of the pointer. The sidebar's links show their names this way only in the rail, where the names are hidden. A unit test fails on any shadow in the console's styles and components.
- Text sizes, colors and borders stay as they are.
- **Acceptance**: the console sweep reads the computed padding of every visible control on every page, in every theme and width, and fails on any control outside the exceptions that isn't 4px 8px, doesn't have 6px corners, or has a fixed or minimum height above its natural one. It also fails on any element with a box shadow or drop-shadow filter, in any state it can reach (hover and focus included).

## 21.10 Visual reference correction (2026-11-26)

A side-by-side capture of every 0.1.79 page against 1.0 showed where the sections above describe the look wrongly or loosely. **The look to rebuild is the 0.1.79 console as captured in the visual reference set** (screenshots of every page in Light, Dark and Dusk at 1440×900 and 390×844, with a page-by-page difference list and measured values). Where this section or the reference set disagrees with 21.1 to 21.9, they win. The main corrections:

- **Surfaces**: the content area, sidebars, project menu, settings menu and title strips are opaque (Light #ffffff, Dark #0a0a0c, Dusk #08080b). No page grid shows in the dashboard in any theme; in Dusk the stars show only on the Agent home and through the header (#0c0b11 at 92% with a 12px blur and a white 12% bottom hairline). Cards in Dusk are #0c0b11; footer and code strips #111017 (Dark #141416).
- **Fonts**: Light and Dark use the system UI stack for interface text, **Space Grotesk** for the brand word, **Bricolage Grotesque** for every title (50.17), and **IBM Plex Mono** for code, keys, container names, URLs and app names (all self-hosted). Dusk uses Geist and Geist Mono as in 21.4, with the same titles and brand word.
- **Page structure**: list and settings pages are hairline-separated strips: a 42px title strip (service pages 48px; settings 65px with a 16px title), a full-width toolbar strip whose search field grows to fill the row (no magnifier) with filters on the right, and a footer pinned to the bottom with "N total" and Previous/Next.
- **Sidebar**: 272px, items 28px tall with 6px gaps, 12px/20px weight 400 (active 500), icon 16px with 12px before the label; no top toggle, no separators but the one above Feedback and Documentation at the bottom (50.18); folds from its right edge on every page (50.19).
- **Project pages**: a 52px icon rail and a 272px project menu with only **Overview** and **Services** (the shared Variables page opens from a service's Variables tab, "Edit shared"). The Compose page and the new-application page show the rail only. The new-application page has its four Git providers two by two, each logo beside its name.
- **Components**: buttons are text only (no leading icons); outlined buttons have a transparent fill and a #eceef3 border; table row actions are plain grey text buttons; a few secondary actions are filled grey and Compose Stop is filled red. Fields are grey-filled (#f7f7f8) in forms. Table headers are filled #f7f7f8, 32px, with an "Actions" header. Members & access has the same tabs as every other page, with counts. Empty states are plain centred text (no icon tile, no dashed box). Avatars are rounded squares, never blue circles. Uppercase labels are 12px weight 500 with 0.6px tracking.
- **Times**: tables and service pages show calendar times ("Today, 8:23 PM"); the bell shows how long ago (50.5); Projects cards and SSH keys show relative times. A clock in a label is the same 12-hour one: "Checked at 8:23 PM", "Busiest at 5:00 PM", "Last refreshed 1:42 PM" (2026-12-25). Logs and lists of requests use 24 hours ("18:35").
- **Wording**: 1.0 uses the original's words where this spec had renamed them: Organization(s) in the switcher and its dialogs, "Traefik" for the router files page, "Error" on deployment pills, "Create Server", "Add Notification", "External port", "Scheduled backups", "Restore…", "Open Terminal" on database pages, "My Account" heading, "Create" on dialog submits, and Postgres and LibSQL. The other database types are written as their makers write them: MySQL, MariaDB, MongoDB, Redis (2026-12-25).
- **Phone**: header with menu button and full crumbs (no brand, no truncation); the navigation sheet is 232px, has no header or close button, and blurs (not darkens) the page; service pages show project tabs, then the back strip, the service tabs, then the action row; the Agent home has a 34px row with icon-only history and new-session buttons, a left-aligned greeting with the box under it and the starters below; phone tables drop less important columns instead of scrolling.
- **Features 1.0 adds stay, drawn in the original's style** (owner's decision, 2026-11-26): the app Logs and Advanced (ports and mounts) tabs; the database Logs tab; Deployments, Domains and Delete sections on the Compose page; service and server tasks with a "Runs on" column on Tasks; host, monitoring and alert cards on About Nearzero; image and data-volume rows on database Settings; Router files editing. Visual comparisons treat these as intended, not as differences.

## 21.11 Blue in every theme, and deploy rows with room (owner's decision, 2026-12-14)

The owner moved the brand from purple to blue (the website's scale) and asked for it in the console's Light and Dark themes too, after finding the service page's Deployments list cramped at a 1000px window.

- **Blue accent in Light and Dark.** The same scale as Dusk: `accent` #3e64e6, `accent-deep` #2f4fc4, `accent-light` #5a80f8.
  - Main buttons are `primary` #3e64e6 with white text, a soft white shade from the top (14% to none), a 1px #2c46a6 edge and a 1px white highlight at 20% along the inside top. Hover is #2f4fc4 in Light and #4f74f0 in Dark. The half-strength button is the same blue at half strength.
  - Selected tabs and menu items: `active-fill` blue at 10% (Light) or 16% (Dark), with `active-text` #2f4fc4 (Light) or #a9beff (Dark).
  - Focus rings, field focus borders, text selection, checkboxes, switches, upload bars and the page-load bar are blue.
  - Status colors, outlined buttons and everything else stay as they were.
- **Deploy rows have two lines.** On a service's Deployments list each row is at least 56px tall:
  - first line: the description as 32.18 says (message cut with an ellipsis, then the short commit and trigger, never cut);
  - second line, in grey: the calendar time and, for a finished deploy, how long it took ("Today, 12:25 PM · 1m 42s");
  - the status pill at the right, centered on both lines.
  - The time never wraps and the pill never shrinks, so a narrow window cuts only the message. On phones the pill sits at the right of the second line.

## 21.12 Service rows, Select mode, the "+" menu and starters (owner's decisions, 2026-12-14)

The owner asked for the Services list without checkboxes, the Agent's "+" to open a menu with every option the box has, no keyboard hint in the box, and better starters.

**Service rows** (the Services page and the Overview's "All services" card):
- Each row opens the service anywhere you click it. Left to right:
  - a 32px type tile (application, Compose or database glyph, 8px corners; databases keep their tinted edge);
  - the name (13px, weight 500) with the type and framework or runtime under it ("Application · Docker"; an unknown framework is left out);
  - the last deploy: its message, cut with an ellipsis, with the short commit in mono, then "Deployed Today, 1:24 AM" (or the deploy's state, such as "Failed …"). A running deploy says "Deploying now" or "Waiting to deploy". A service never deployed says "Not deployed yet";
  - the status pill (Running, Not running, Deploying, Error);
  - on the Services page, the row menu (Open service, Delete service).
- Rows are at least 64px tall. On phones the last deploy is hidden and the pill and menu stay at the right.

**Select mode** (the Services page, for people who can delete services):
- No checkboxes show until the page header's **Select** button is pressed; it then reads **Cancel**.
- In Select mode a tap anywhere on a row picks it. The type tile becomes a 22px ring, and a picked row fills with the blue tint, a 2px blue edge at the left and a blue ticked circle. Rows the person can't delete are faded and can't be picked. Row menus hide.
- A floating bar holds at the bottom of the window: "Pick services to delete" or "N selected", **Select all** (or **Clear** when all are picked), **Cancel**, and the red **Delete N services**. Delete opens the teardown dialog of 5.1 for the picked services.
- Cancel, Escape (when no dialog or menu is open) or the header button leave Select mode and clear the picks. Keyboard and screen readers still use a real checkbox under each row.

**The "+" menu** (19.3): a 296px menu with 12px corners above the "+" (below when there is no room). Items are 34px with 16px icons and labels on one line. A section label "Response mode" sits over the two modes, with a blue tick on the current one. Lists of projects and servers open in place under a back row. In Dusk the menu is glass. While the menu is open, "+" takes the blue tint.

**Starters** (19.2): four cards in two columns with a 10px gap (one column on phones). Each card has 12px corners, a 32px blue-tinted icon tile, the label (13px, weight 500), one line in grey on what happens, and an arrow at the right. On hover or keyboard focus: a blue edge, a light blue tint, the icon tile filled blue with a white icon, and the arrow slides in. On touch screens the arrow always shows.

## 21.13 Black, not blue, and icon buttons without a box (owner's decision, 2026-12-14)

The owner asked for the console to match the website's new look: pure black behind everything in Dark and Dusk, with blue kept for the things you act on, and icon buttons drawn as bare icons. Where 21.2, 21.3, 21.5, 21.10, 21.11 or 21.12 disagree with this section, it wins.

**Dark and Dusk are black, not blue.**
- `page`, `raised`, `surface`, `composer` and `code` are #000000 in both themes, so the header, sidebars, panels, menus, popovers, dialogs, drawers, cards, code and terminal areas and table headers are black. Translucent layers are black at their old strength: in Dusk the glass is black at 62%, grid cells at 88%, the header at 92% and panels at 97%; the sheet backdrop is black at 50% in both themes.
- `muted` (quiet fills such as footer strips, tiles and inline code) is a neutral grey: #141414 in Dark, #111111 in Dusk. Dark's `hover` is white at 8% (Dusk keeps white at 6%), and Dark's filled grey buttons are white at 10% (14% on hover).
- No background in Dark or Dusk is blue, navy or violet, however faint. Dusk loses the blue wash behind its stars and the sunrise glow on the Agent home; the stars and the moon stay. The `moonlight` line is white at 50%. Popovers, question bubbles, the quote chip, the "+" menu and the Deep research chip are black or neutral, and the dot texture of outlined buttons in Dusk is white at 8%.
- Selected, active and hovered items take the neutral `hover` fill instead of the blue tint: the current sidebar item, tab and menu item, picked service rows, chosen options, the Deep research chip and hovered starters. `active-fill` equals `hover` in both themes.
- Blue stays on the thing itself: the text of the current item, indicator bars and underlines, the left edge and tick of a picked row, focus rings and field focus borders, switches, checkboxes, progress, links, primary buttons (and Dusk's pixel buttons), the send button, a hovered starter's icon tile, chart lines and text selection.
- Lines keep their values: Dark's greys and Dusk's white at 8% to 20%.
- The browser bar color follows `page`, so it is #000000 in Dark and Dusk.

**Icon buttons have no box, in every theme.**
- A button that shows only an icon, or an icon with a short word such as "Copy", has no border and no fill, at rest, on hover and while its menu is open. Hover only brightens the icon from grey to the text color; the 26px button keeps the hit area.
- This covers the menu and sidebar toggles, the bell, the theme picker's options (one bordered control, 50.6), the close buttons of dialogs and drawers, back arrows, row action icons, copy and reveal buttons, refresh icons and the Agent's "+".
- Marking an icon button as outlined no longer draws a box, and the Dusk pixel glow never lights an icon button.
- Labelled buttons (primary, secondary, outlined or ghost with text), fields, search boxes, selects, segmented controls, tabs, filter chips, avatars and status pills keep their boxes.
- Light keeps its backgrounds; this is the only rule here that changes it.

**Acceptance**
- In Dark and Dusk, no element on a dashboard page has a blue, navy or violet background, apart from primary buttons, status pills, unread badges, switches, checkboxes, progress bars, the moon and chart marks.
- In Light, Dark and Dusk every icon button has a transparent background and border at rest, on hover and with its menu open.
- The Agent home in Dusk is black with stars and the moon, and no blue glow rises from the bottom.

## 21.14 Less on screen: details behind an ⓘ (owner's decision, 2026-12-14)

The owner found Analytics, Deployments, Domains and a service's Overview too crowded for an ordinary user, especially on a phone, and had to scroll far to reach the requests themselves. The rule: each list shows what most people need to tell its rows apart, and the rest of a row is one tap or hover away behind an ⓘ. Where 13, 32.18, 32.33, 37.1 or other sections disagree with this one, this section wins. Since 2026-12-24 the same holds for explanations on every page, card, dialog and field (50.16).

**The ⓘ button.**
- A bare 12px or 14px info icon in grey, with a 24px hit area and no box (21.13). Hover brightens it to the text color.
- With a mouse, hovering it opens a small bubble after a moment; moving into the bubble keeps it open, so its text can be selected. Moving to it with Tab opens it too; focus that an opening dialog puts on it doesn't, so a bubble never covers the form that just opened.
- A click or tap pins it open, and a second click, a click elsewhere, Escape or leaving the page closes it. On touch screens a tap is the only way to open it.
- The bubble is 12px text on the raised color, with a strong line, 6px corners and a shadow, at most 20rem wide and always 8px inside the window. It sits under the icon, or above it when there is no room below, and follows the icon while the page scrolls, closing once the icon is out of the window.
- A list's bubble is a two-column list of labels in grey and values. Labels with no value are left out.
- Clicking or pressing Enter on a row's ⓘ never opens that row's drawer or link.
- Screen readers hear the button by name ("More about this request") and the bubble as its description.

**Analytics.**
- Two views under the title, as a segmented control: **Overview** (the numbers, charts and top lists) and **Requests** (the request log, with its count). The choice is kept in the address (`?view=requests`), and the filters apply to both. Clear filters keeps the view.
- (Since 1.4.9 the request log is one row per visit, with the columns Time, Status, Service, Request, Country and Duration, and no ⓘ: [51](51-visits-one-width-and-own-roles.md) 51.1.)
- The request log's columns are Time, Request (the method in small grey type before the host and path), Status, Project · service, Country and an ⓘ with the client, the country's full name, the server and how long it took. The header reads "Project · service" at every width.
- On phones each request is two lines: the request with its status, then the time, the service, the country and the ⓘ.
- The note on where countries come from and the note under the 95th percentile are ⓘ buttons beside their titles.

**A project's Logs.**
- The search sits on its own line on phones, then the range, a **Filters** button and Refresh on one line. There is no Follow in Logs, here or in App output (owner's request, 2026-12-15): the requests stay put until Refresh, and App output stays live. Status, service, host and country are in the Filters panel, which stays open while you pick, as on Analytics. The button counts the filters in use and names them on hover.
- On phones the summary shows only the three numbers side by side; the chart per hour is left out.
- Requests are grouped into visits: one row per visitor's visit, showing its newest request and how many it made, that opens to its requests (37.4).

**Deployments.**
- The search and a **Filters** button on one line, with project, environment and status in the Filters panel and a Clear filters button while any is in use.
- The columns are Service (with its project), Status (with "Current" beside it), Commit (the message only), Deployed and an ⓘ with the environment, branch, short commit, how it was started, how long it took (kept up to date while it runs) and, for a failed deploy, why it failed.
- Below 1024px each deployment is two lines: the service and project with the status pills at the right, then the message, the time and the ⓘ. Under the pointer the whole row takes one fill, edge to edge. Its cells take none, since a fill on each would show as strips with the gaps between them left bare.

**Domains.**
- Each hostname row shows the hostname with copy and visit, the service, and the DNS and HTTPS pills. Where its DNS is managed ("Your DNS provider", a zone), the project and environment, and the DNS and HTTPS notes are in the ⓘ beside Details.
- On phones DNS and HTTPS share one line. The line repeating the page's description above the list is gone.

**A service's Overview.**
- The summary card shows Domain, Status and Source ("Docker · nginx:alpine", "GitHub · acme/shop"). The Source ⓘ holds the kind of source, the repository or image, the branch, the container and the port with where it came from (32.27b).
- On phones the Domain takes the first line, and Status and Source share the second.
- The ⓘ beside each section title (Source, Build, Deployments) is the same button.

**Acceptance**
- At 375px, the first request on Analytics' Requests view and on a project's Logs is above the middle of the first screen.
- At 375px, no deployment row, hostname row or request row is more than three lines tall.
- Every fact moved behind an ⓘ is still on the page, reachable by hover, keyboard focus and tap, and read out by screen readers.

## 21.15 Buttons in the title row, one row of tabs, white switchers (owner's decision, 2026-12-14)

The owner found a service page on a phone hard to use: the service's buttons sat on a row of their own under its tabs, and the project's Overview, Services and Logs tabs stayed above the service's own tabs. The rule: a page's buttons belong in its title row, beside the back arrow and the name, and a page never stacks two rows of tabs. Where 6.2, 21.10 or other sections disagree with this one, this section wins.

**Title rows.**
- A service page's title row holds the back arrow, the name and every action at the right. The strip under it holds only the service's tabs.
- On phones (below 640px) the title row keeps the main action (Deploy or Redeploy), Cancel while a deploy runs, and Visit or Create URL. Reload (redeploy), Start, Stop, Reload and Terminal move under a **More** button (an icon button, 21.13) at the row's end. More is left out when there is nothing to put in it.
- A deployment's page and a preview's page work the same way. On phones the deployment's Open service and Redeploy this version, and the preview's Open on phone and Redeploy, move under More.
- Firewall keeps its **Server** dropdown and Strict mode in its title row; its tabs sit in the strip under it.
- On phones, Domains keeps Add domain and More beside its title, with the description on the line under both. Analytics keeps Refresh and Settings beside its title, with "Recording requests" and "Last refreshed" on the line under it.

**One row of tabs.**
- While a service is open (its tabs, or one of its previews), the project's row of tabs (Overview, Services, Logs, shown below 1024px) is left out. The back arrow returns to Services. On wider screens the project's column stays beside the page.

**Switchers.**
- In Dark and Dusk, the chosen part of every switcher is white (#fafafa) with black text: tabs, segmented controls (Analytics' Overview and Requests, Logs' Requests and App output, the Members switches), the time range and the status choices in Filters panels. A count inside the chosen part is dark grey on a faint grey box. Light is unchanged. Lists in menus and the navigation keep their own highlight.
- A switcher with only one choice isn't shown. The Projects page has no "All" switcher: search and sort share one line, also on phones.

**Project Overview on phones.**
- For now the canvas is left out on phones. Overview opens on All services, and the Domains page has the DNS records.
- On the canvas, a domain card whose server's address isn't known says "pointing to the server's public IPv4 address" in plain words, not as code.

**Notifications.**
- The bell's panel is the title and a button to Settings → Notifications over a hairline, then rows with no boxes: each deployment is one line, an icon, what happened and how long ago (50.5). The full date is the time's hover title. The unread dot sits in the row's left margin. An invitation keeps "Role: …" and "Expires: …", its time in the same short form.

**Not built yet.**
- A page whose control-plane side isn't built yet is shown by a development server only, so it can be worked on; a production build leaves it out and its address answers "Page not found" (`lib/unfinished.ts`). Nothing is held back now. Infrastructure → Firewall was until its rules reached the routers in 1.4.3 (37.2, 37.3), and an app's pull request previews until their backend arrived in 1.4.5 (33.1).

**Acceptance**
- At 375px, on every page with a title row, every visible button in that row is on the same line as the title.
- At 375px, a service page shows exactly one row of tabs.
- In Dark and Dusk, every chosen tab or segment has a white fill and black text.

## 21.16 One button everywhere (owner's decision, 2026-12-24)

The owner saw the console's Sign in button beside the website's Install button and asked for one button style in every place. The website's pixel button is the one. Where 21.5, 21.10, 21.11 or 21.13 disagree with this section, this section wins.

- **Primary**, in Light, Dark and Dusk alike: a vertical shade from #6b8dff to #3e64e6, white dots at 16% every 3px, a 1px #2c46a6 edge and a 1px white line at 22% along the inside top, white text. Hover is #7b9bff to #4f74f0. The line is part of the fill, so there is still no shadow.
- **Outlined**: transparent with its hairline edge and the same dots, very faint: blue at 13% in Light, white at 8% in Dark and Dusk. The edge turns blue under the pointer.
- **Half strength, grey and red** buttons keep their colors and gain the dots.
- **The glow** under the pointer and the ripple on a click (21.5) run in every theme. They stay off when the person asks for reduced motion.
- **Icon buttons** keep no edge, no fill and no dots (21.13). Text buttons in rows and menus stay plain.
- Sizes, fonts and spacing don't change.
- The website uses its `PixelButton` for every button, the docs, guides and compare pages included.
