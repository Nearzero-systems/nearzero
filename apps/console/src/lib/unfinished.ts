/**
 * Pages whose control-plane side isn't built yet: an application's pull request previews (spec
 * 33.1). A development server shows them, so they can be worked on and looked at; a production
 * build leaves them out (spec 21.15): no Previews tab, and their addresses answer "Page not
 * found". Turn this on once their backend exists. (The Firewall was here until 1.4.3, when its
 * rules began to reach the routers, spec 37.)
 *
 * It reads the mode, not `DEV`: every `astro build` is in production mode, while `DEV` follows
 * NODE_ENV, which `bun test` sets to "test", so a build made under it would still show them.
 */
export const SHOW_UNFINISHED: boolean = import.meta.env.MODE === "development";
