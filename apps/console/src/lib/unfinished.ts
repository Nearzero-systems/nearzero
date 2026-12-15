/**
 * Holds back pages whose control-plane side isn't built yet (spec 21.15): a development server
 * shows them, so they can be worked on and looked at; a production build leaves them out, and
 * their addresses answer "Page not found". Nothing is held back now. The Firewall was until 1.4.3,
 * when its rules began to reach the routers (spec 37), and an application's pull request previews
 * until 1.4.5, when their backend arrived (spec 33.1).
 *
 * It reads the mode, not `DEV`: every `astro build` is in production mode, while `DEV` follows
 * NODE_ENV, which `bun test` sets to "test", so a build made under it would still show them.
 */
export const SHOW_UNFINISHED: boolean = import.meta.env.MODE === "development";
