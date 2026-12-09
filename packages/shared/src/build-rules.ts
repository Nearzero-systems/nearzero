/**
 * How a service's variables reach its build (spec 23.4, 05 5.5, 30b R2-05). A value is a secret
 * unless its name says it is meant to be public: then it may be a build argument and end up in
 * the built image, the way frameworks bake such values into the browser bundle. Every other value
 * reaches a build only as a build secret, never on a command line or in the image.
 */

/** Prefixes frameworks use for values meant for the browser, and builder settings. */
export const PUBLIC_BUILD_PREFIXES = [
  "NEXT_PUBLIC_",
  "VITE_",
  "PUBLIC_",
  "REACT_APP_",
  "NUXT_PUBLIC_",
  "EXPO_PUBLIC_",
  "GATSBY_",
  "VUE_APP_",
  "STORYBOOK_",
  "NIXPACKS_",
  "RAILPACK_",
  "BP_",
] as const;

/** Names that are settings, not secrets. */
export const PUBLIC_BUILD_NAMES = ["PORT", "NODE_ENV", "CI"] as const;

export function isPublicBuildVariable(name: string): boolean {
  return (
    (PUBLIC_BUILD_NAMES as readonly string[]).includes(name) ||
    PUBLIC_BUILD_PREFIXES.some((prefix) => name.startsWith(prefix))
  );
}

/**
 * Names a build tool's own process never takes from a service: they steer the tool, the Docker
 * CLI or the system's loader (which runs as root on the server), not the build. Such a variable
 * still reaches Dockerfile and Nixpacks builds as a build secret.
 */
const TOOL_NAMES = new Set([
  "PATH",
  "HOME",
  "SHELL",
  "ENV",
  "BASH_ENV",
  "IFS",
  "TMPDIR",
  "PWD",
  "OLDPWD",
  "USER",
  "LOGNAME",
  "HOSTNAME",
]);
const TOOL_PREFIXES = [
  "LD_",
  "DYLD_",
  "DOCKER_",
  "BUILDKIT_",
  "BUILDX_",
  "COMPOSE_",
  "NEARZERO_",
  "XDG_",
  "GIT_",
  "SSH_",
  "SSL_",
];

export function isBuildToolName(name: string): boolean {
  return TOOL_NAMES.has(name) || TOOL_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/** The component label of a service's build cache volumes (spec 3.3, 23.1; B2-22). */
export const BUILD_CACHE_COMPONENT = "build-cache";

/**
 * The buildpacks caches pack named itself, without labels: before each cache got its own
 * `--cache` value (spec 32.24), pack 0.40 read only the first of the two, and made a new launch
 * cache volume on every build, which teardown and uninstall must still find (spec 32.10). pack
 * names such a volume `pack-cache-<repository>_<tag>-<12 hex digits>.launch`, the repository's
 * `/` turned into `_` and every aux, com, con, lpt, nul and prn in the name spelled with
 * underscores (a_u_x). Nearzero builds `nearzero/<app name>:<first 8 hex digits of the
 * deployment id>`, so its caches are `pack-cache-nearzero_<app name>_<8 hex>-<12 hex>.launch`;
 * a person's own (`pack-cache-myapp_latest-…`, `pack-cache-library_…`) never match. Only launch
 * caches: Nearzero's runners never made `.build` or `.kaniko` ones (spec 32.28f). A name that
 * matches is Nearzero's only when its app is one Nearzero ran on that server
 * ({@link packCacheApp}). The uninstaller matches the same pattern (installer/uninstall.sh,
 * NZU_PACK_CACHE).
 */
export const NEARZERO_PACK_CACHE =
  /^pack-cache-nearzero_[a-z0-9._-]+_[0-9a-f]{8}-[0-9a-f]{12}\.launch$/;

const PACK_RESERVED = ["aux", "com", "con", "lpt", "nul", "prn"];

/** A name as pack writes it into a cache volume's name (its renaming of Windows' reserved names). */
export function packVolumeText(text: string): string {
  let out = text;
  for (const word of PACK_RESERVED) out = out.replaceAll(word, word.split("").join("_"));
  return out;
}

/**
 * Whether a volume is named like a cache pack made for one of Nearzero's images; given an app
 * name, for that app's own image (`nearzero/<app name>`, which no other service builds).
 */
export function isNearzeroPackCache(volume: string, appName?: string): boolean {
  if (!NEARZERO_PACK_CACHE.test(volume)) return false;
  if (appName === undefined) return true;
  const prefix = `pack-cache-nearzero_${packVolumeText(appName)}_`;
  return (
    volume.startsWith(prefix) &&
    /^[0-9a-f]{8}-[0-9a-f]{12}\.launch$/.test(volume.slice(prefix.length))
  );
}

/**
 * The app of those given that a pack cache volume was made for, or null when its name matches
 * none of them (spec 32.28f): a cache named like Nearzero's for an app Nearzero didn't run there
 * isn't taken for Nearzero's.
 */
export function packCacheApp(volume: string, apps: Iterable<string>): string | null {
  if (!NEARZERO_PACK_CACHE.test(volume)) return null;
  for (const app of apps) if (isNearzeroPackCache(volume, app)) return app;
  return null;
}
