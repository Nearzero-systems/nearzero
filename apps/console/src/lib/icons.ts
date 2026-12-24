/**
 * The console's line icons (spec 21.5): drawn on a 24px grid with a 2px stroke and round caps and
 * joins. Each entry is the inside of an <svg>; `iconSvg` wraps it for client-side use.
 */

const ICONS = {
  // Navigation (spec 21.10): a dot grid, a square grid, a rocket, a circular arrow, a rising
  // trend line, a cluster of three circles and a globe.
  agent:
    '<g fill="currentColor" stroke="none"><circle cx="4" cy="4" r="2.4"/><circle cx="12" cy="4" r="2.4" opacity=".35"/><circle cx="20" cy="4" r="2.4"/><circle cx="4" cy="12" r="2.4"/><circle cx="12" cy="12" r="2.4"/><circle cx="20" cy="12" r="2.4" opacity=".35"/><circle cx="4" cy="20" r="2.4"/><circle cx="12" cy="20" r="2.4" opacity=".35"/><circle cx="20" cy="20" r="2.4"/></g>',
  projects:
    '<rect x="3" y="3" width="7.5" height="7.5" rx="1.75"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="1.75"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="1.75"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.75"/>',
  deployments:
    '<path d="M8 16C9.5 9.5 14 4.5 21 3c-1.5 7-6.5 11.5-13 13z"/><path d="M10.5 10.5 5.5 10 3 13l4.5 2M13.5 13.5l.5 5-3 2.5-2-4.5"/><circle cx="15.5" cy="8.5" r="1.3"/><path d="M5.5 18.5 3 21"/>',
  tasks: '<path d="M21 12a9 9 0 1 1-3.1-6.8"/>',
  // pathLength="1" lets the sidebar draw the line from its start (spec 32.4); drawn whole, the
  // icon looks the same.
  analytics:
    '<path d="M2.5 18 9 11.5l4 4L21 7.5" pathLength="1"/><path d="M15.5 7.5H21V13" pathLength="1"/>',
  servers:
    '<circle cx="12" cy="7" r="4.25"/><circle cx="7" cy="16" r="4.25"/><circle cx="17" cy="16" r="4.25"/>',
  domains:
    '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17"/><path d="M12 3.5c2.3 2.4 3.5 5.3 3.5 8.5s-1.2 6.1-3.5 8.5c-2.3-2.4-3.5-5.3-3.5-8.5s1.2-6.1 3.5-8.5z"/>',
  // Status page: a pulse line, drawn from its start on hover (spec 32.4).
  status: '<path d="M2.5 12.5h4l2.5-6.5 5 12 2.5-5.5h5" pathLength="1"/>',
  // Firewall: a shield.
  shield:
    '<path d="M12 3.5 19.5 6.5v5.25c0 4.4-3.1 7.6-7.5 8.75-4.4-1.15-7.5-4.35-7.5-8.75V6.5z"/>',
  // The menu's bottom (spec 50.18): a speech bubble whose dots play in turn, a book that draws
  // itself, and the marks of the places Nearzero is on, in the text's own color.
  feedback:
    '<path d="M20.5 11.5c0 3.9-3.8 7-8.5 7-1 0-2-.15-2.9-.4L4.5 20l1.2-3.6c-1.4-1.3-2.2-3-2.2-4.9 0-3.9 3.8-7 8.5-7s8.5 3.1 8.5 7z"/><path d="M8.5 11.5h.01"/><path d="M12 11.5h.01"/><path d="M15.5 11.5h.01"/>',
  docs: '<path d="M5.5 5.5a2 2 0 0 1 2-2h10v14h-10a2 2 0 0 0-2 2z" pathLength="1"/><path d="M5.5 19.5a2 2 0 0 0 2 1h10v-3.5" pathLength="1"/>',
  discord:
    '<g fill="currentColor" stroke="none" transform="translate(1.2 3.6) scale(.0844)"><path d="M216.856 16.597A208.5 208.5 0 0 0 164.042 0c-2.275 4.113-4.933 9.645-6.766 14.046q-29.538-4.442-58.533 0c-1.832-4.4-4.55-9.933-6.846-14.046a207.8 207.8 0 0 0-52.855 16.638C5.618 67.147-3.443 116.4 1.087 164.956c22.169 16.555 43.653 26.612 64.775 33.193A161 161 0 0 0 79.735 175.3a136.4 136.4 0 0 1-21.846-10.632a109 109 0 0 0 5.356-4.237c42.122 19.702 87.89 19.702 129.51 0a132 132 0 0 0 5.355 4.237a136 136 0 0 1-21.886 10.653c4.006 8.02 8.638 15.67 13.873 22.848c21.142-6.58 42.646-16.637 64.815-33.213c5.316-56.288-9.08-105.09-38.056-148.36M85.474 135.095c-12.645 0-23.015-11.805-23.015-26.18s10.149-26.2 23.015-26.2s23.236 11.804 23.015 26.2c.02 14.375-10.148 26.18-23.015 26.18m85.051 0c-12.645 0-23.014-11.805-23.014-26.18s10.148-26.2 23.014-26.2c12.867 0 23.236 11.804 23.015 26.2c0 14.375-10.148 26.18-23.015 26.18"/></g>',
  x: '<g fill="currentColor" stroke="none" transform="translate(2.4 2.4) scale(.8)"><path d="M18.901 1.153h3.68l-8.04 9.19L24 22.846h-7.406l-5.8-7.584-6.638 7.584H.474l8.6-9.83L0 1.154h7.594l5.243 6.932ZM17.61 20.644h2.039L6.486 3.24H4.298Z"/></g>',
  github:
    '<g fill="currentColor" stroke="none" transform="translate(1.2 1.2) scale(.9)"><path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/></g>',
  support:
    '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="3.5"/><path d="M6 6l3.5 3.5M14.5 14.5 18 18M18 6l-3.5 3.5M9.5 14.5 6 18"/>',
  bell: '<path d="M6.5 16.5v-5a5.5 5.5 0 0 1 11 0v5l1.5 2h-14z"/><path d="M10 20.5a2 2 0 0 0 4 0"/>',
  menu: '<path d="M4.5 7h15M4.5 12h15M4.5 17h15"/>',
  "chevron-down": '<path d="M7 10l5 5 5-5"/>',
  "chevron-right": '<path d="M10 7l5 5-5 5"/>',
  "chevron-left": '<path d="M14 7l-5 5 5 5"/>',
  "chevron-up": '<path d="M7 14l5-5 5 5"/>',
  "chevrons-up-down": '<path d="M7.5 9.5 12 5l4.5 4.5M7.5 14.5 12 19l4.5-4.5"/>',
  check: '<path d="M5.5 12.5l4 4 9-9"/>',
  sun: '<circle cx="12" cy="12" r="3.75"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6 7 7M17 17l1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4"/>',
  moon: '<path d="M19.5 14.5A7.5 7.5 0 0 1 9.5 4.5a7.5 7.5 0 1 0 10 10z"/>',
  sunset:
    '<path d="M3.5 17.5h17M8 20.5h8"/><path d="M7.5 17.5a4.5 4.5 0 0 1 9 0"/><path d="M12 6v3.5M6.2 10.7l1.5 1.5M17.8 10.7l-1.5 1.5"/>',
  user: '<circle cx="12" cy="8.5" r="3.5"/><path d="M5 20a7 7 0 0 1 14 0"/>',
  settings:
    '<path d="M4.5 7.5h9M17.5 7.5h2M4.5 16.5h3M11.5 16.5h8"/><circle cx="15.5" cy="7.5" r="2"/><circle cx="9.5" cy="16.5" r="2"/>',
  logout:
    '<path d="M14.5 4.5h3a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2h-3"/><path d="M10 8l-4 4 4 4M6 12h9.5"/>',
  plus: '<path d="M12 5.5v13M5.5 12h13"/>',
  search: '<circle cx="11" cy="11" r="6"/><path d="M15.5 15.5 19.5 19.5"/>',
  copy: '<rect x="8.5" y="8.5" width="11" height="11" rx="2"/><path d="M15.5 8.5v-2a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2"/>',
  external:
    '<path d="M13.5 4.5h6v6M19.5 4.5l-8.5 8.5"/><path d="M17.5 13.5v4a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2h4"/>',
  close: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
  history:
    '<path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3L4.5 9"/><path d="M4.5 4.5V9H9"/><path d="M12 8v4l2.5 2"/>',
  "arrow-up": '<path d="M12 19V5.5M6.5 11 12 5.5l5.5 5.5"/>',
  folder:
    '<path d="M3.5 7a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>',
  "arrow-down": '<path d="M12 5v13.5M6.5 13 12 18.5l5.5-5.5"/>',
  "arrow-right": '<path d="M5 12h13.5M13 6.5l5.5 5.5-5.5 5.5"/>',
  "arrow-left": '<path d="M19 12H5.5M11 6.5 5.5 12l5.5 5.5"/>',
  "eye-off":
    '<path d="M4 4l16 16"/><path d="M10.6 6.1A9.8 9.8 0 0 1 12 6c6 0 9.5 6 9.5 6a16.6 16.6 0 0 1-3 3.6M6.6 7.6A16.4 16.4 0 0 0 2.5 12s3.5 6.5 9.5 6.5a9.5 9.5 0 0 0 4.4-1.1"/><path d="M9.9 10a2.75 2.75 0 0 0 3.9 3.9"/>',
  research: '<circle cx="12" cy="12" r="8.5"/><path d="M15.5 8.5l-2 5-5 2 2-5z"/>',
  // A bolt: the message box's Standard response mode.
  bolt: '<path d="M13 2.5 4.5 13.5H12l-1 8 8.5-11H12z"/>',
  // A paperclip: the message box's "Upload a file".
  paperclip:
    '<path d="M20.5 11.4 12 19.9a5.25 5.25 0 0 1-7.4-7.4l8.5-8.5a3.5 3.5 0 0 1 5 5l-8.5 8.4a1.75 1.75 0 0 1-2.5-2.4l7.9-7.9"/>',
  // A single server: two stacked units with their lights (the Agent's "Set up a server").
  server:
    '<rect x="4" y="4" width="16" height="7" rx="1.75"/><rect x="4" y="13" width="16" height="7" rx="1.75"/><path d="M7.5 7.5h.01M7.5 16.5h.01"/>',
  // A painter's palette (Profile: choose the initials' color).
  palette:
    '<path d="M12 3.5a8.5 8.5 0 0 0 0 17c1.2 0 1.9-.8 1.9-1.8 0-.5-.2-.9-.5-1.3-.3-.3-.5-.8-.5-1.3 0-1 .8-1.8 1.8-1.8h2.1a4.2 4.2 0 0 0 4.2-4.2c0-3.6-4-6.6-9-6.6z"/><circle cx="7.5" cy="11.5" r="1"/><circle cx="10" cy="7.5" r="1"/><circle cx="14.5" cy="7.5" r="1"/>',
  sidebar: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M9.5 4.5v15"/>',
  more: '<path d="M6 12h.01M12 12h.01M18 12h.01" stroke-width="3"/>',
  database:
    '<ellipse cx="12" cy="6.5" rx="7" ry="3"/><path d="M5 6.5v11c0 1.7 3.1 3 7 3s7-1.3 7-3v-11"/><path d="M5 12c0 1.7 3.1 3 7 3s7-1.3 7-3"/>',
  app: '<path d="M12 3.5l7.5 4.2v8.6L12 20.5l-7.5-4.2V7.7z"/><path d="M4.5 7.7 12 12l7.5-4.3M12 12v8.5"/>',
  compose:
    '<path d="M12 4l8.5 4.3L12 12.6 3.5 8.3z"/><path d="M3.5 12.2 12 16.5l8.5-4.3M3.5 16 12 20.3l8.5-4.3"/>',
  alert: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5v5.5M12 16.5h.01"/>',
  info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5.5M12 7.5h.01"/>',
  git: '<circle cx="6.5" cy="5.5" r="2"/><circle cx="6.5" cy="18.5" r="2"/><circle cx="17.5" cy="7.5" r="2"/><path d="M6.5 7.5v9M17.5 9.5c0 3.8-3.6 5.2-9.3 6.5"/>',
  terminal:
    '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M7.5 9.5l3 2.5-3 2.5M12.5 15h4"/>',
  key: '<circle cx="8" cy="15.5" r="4"/><path d="M11 12.5l8-8M15.5 8l2.5 2.5"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  sort: '<path d="M7.5 4.5v15M4.5 7.5l3-3 3 3M16.5 19.5v-15M13.5 16.5l3 3 3-3"/>',
  trash: '<path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l1 12.5h9l1-12.5M10 11v5M14 11v5"/>',
  edit: '<path d="M4.5 19.5h4l10-10-4-4-10 10z"/><path d="M13 7l4 4"/>',
  // Reply: an arrow turning back to the left.
  reply: '<path d="M9.5 14.5L4.5 9.5l5-5"/><path d="M4.5 9.5h9a6 6 0 0 1 6 6v3"/>',
  refresh: '<path d="M19.5 11.5a7.5 7.5 0 1 0-2.2 5.8"/><path d="M19.5 5v6.5H13"/>',
  mail: '<rect x="3.5" y="5.5" width="17" height="13" rx="2"/><path d="M3.5 7.5 12 13l8.5-5.5"/>',
  brand: '<circle cx="12" cy="12" r="8"/><path d="M8.6 15.4 15.4 8.6"/>',
  download:
    '<path d="M12 4.5v10.5M7.5 10.5 12 15l4.5-4.5"/><path d="M4.5 16.5v1a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-1"/>',
  eye: '<path d="M2.5 12s3.5-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.5 6.5-9.5 6.5S2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.75"/>',
  users:
    '<circle cx="9" cy="8.5" r="3.25"/><path d="M3 19.5a6 6 0 0 1 12 0"/><path d="M15.5 5.5a3.25 3.25 0 0 1 0 6.25M17.5 14a6 6 0 0 1 3.5 5.5"/>',
  lock: '<rect x="5" y="10.5" width="14" height="9.5" rx="2"/><path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5"/>',
  // A service's run actions (spec 42): Start, Stop.
  play: '<path d="M7.5 5v14l11.5-7z"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="1.75"/>',
  // A phone (Open on phone).
  phone: '<rect x="6.5" y="2.5" width="11" height="19" rx="2.25"/><path d="M11 18.5h2"/>',
  // Git words on service and preview pages (spec 42): a branch, a commit and a pull request.
  branch:
    '<circle cx="6.5" cy="5.5" r="2"/><circle cx="6.5" cy="18.5" r="2"/><circle cx="17.5" cy="6.5" r="2"/><path d="M6.5 7.5v9M17.5 8.5c0 4.5-4.5 5-9.6 7.6"/>',
  commit: '<circle cx="12" cy="12" r="3.25"/><path d="M3 12h5.75M15.25 12H21"/>',
  repo: '<path d="M18.5 3.5h-11a2 2 0 0 0-2 2v13"/><path d="M18.5 3.5v13h-11a2 2 0 0 0 0 4h2.5"/><path d="M13 18.5v3l1.75-1.25 1.75 1.25v-3z"/>',
  "pull-request":
    '<circle cx="6.5" cy="5.5" r="2"/><circle cx="6.5" cy="18.5" r="2"/><circle cx="17.5" cy="18.5" r="2"/><path d="M6.5 7.5v9M17.5 16.5V10a3 3 0 0 0-3-3H11M13.5 4.5 11 7l2.5 2.5"/>',
  // A clock: when something happened.
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  // A browser window: a site's screenshot that isn't there yet.
  window:
    '<rect x="3" y="4.5" width="18" height="15" rx="2"/><path d="M3 9h18M6.5 6.75h.01M9 6.75h.01"/>',
} as const;

export type IconName = keyof typeof ICONS;

export function iconInner(name: IconName): string {
  return ICONS[name];
}

export function iconSvg(name: IconName, className = ""): string {
  return `<svg class="${className}" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${ICONS[name]}</svg>`;
}
