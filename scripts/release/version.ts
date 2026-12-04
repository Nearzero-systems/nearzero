import { VERSION } from "../../packages/shared/src/version.ts";

/**
 * What a release tag publishes (spec 32.17): its version, and whether GitHub shows it as a
 * pre-release. A version with a pre-release part (1.1.0-dev, 1.2.0-rc.1) is published as a
 * pre-release and never marked Latest; a plain version (1.1.0, or 1.1.0+build.5, whose build
 * part isn't a pre-release) is a normal release.
 *
 *   bun scripts/release/version.ts v1.1.0-dev
 *
 * prints, for the release workflow to append to $GITHUB_OUTPUT:
 *
 *   version=1.1.0-dev
 *   prerelease=true
 *   release-flags=--prerelease --latest=false
 *
 * It stops when the tag isn't v<major>.<minor>.<patch> (with an optional -pre-release and
 * +build part, as semver.org writes them) or doesn't match VERSION in
 * packages/shared/src/version.ts, so a release always says the version the product reports.
 */

export interface Release {
  version: string;
  prerelease: boolean;
  /** What `gh release create` needs for this kind of release. */
  flags: string[];
}

const IDENTIFIER = "(?:0|[1-9]\\d*|\\d*[a-zA-Z-][0-9a-zA-Z-]*)";
const SEMVER = new RegExp(
  `^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)` +
    `(?:-(${IDENTIFIER}(?:\\.${IDENTIFIER})*))?` +
    `(?:\\+([0-9a-zA-Z-]+(?:\\.[0-9a-zA-Z-]+)*))?$`,
);

export function releaseOf(tag: string, productVersion: string = VERSION): Release {
  if (!tag.startsWith("v")) {
    throw new Error(
      `The tag ${tag} doesn't name a version. Tag releases like v1.1.0 or v1.1.0-dev.`,
    );
  }
  const version = tag.slice(1);
  const parts = version.match(SEMVER);
  if (!parts) {
    throw new Error(
      `The tag ${tag} isn't a version like v1.1.0 or v1.1.0-dev (major.minor.patch, then an optional -pre-release part).`,
    );
  }
  if (version !== productVersion) {
    throw new Error(
      `The tag ${tag} doesn't match VERSION "${productVersion}" in packages/shared/src/version.ts. Tag v${productVersion}, or change VERSION first.`,
    );
  }
  const prerelease = parts[4] !== undefined;
  return { version, prerelease, flags: prerelease ? ["--prerelease", "--latest=false"] : [] };
}

if (import.meta.main) {
  const tag = process.argv[2];
  try {
    if (!tag || process.argv.length > 3) {
      throw new Error("Usage: bun scripts/release/version.ts <tag>, for example v1.1.0-dev");
    }
    const release = releaseOf(tag);
    process.stdout.write(
      `version=${release.version}\nprerelease=${release.prerelease}\nrelease-flags=${release.flags.join(" ")}\n`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(process.env.GITHUB_ACTIONS === "true" ? `::error::${message}` : message);
    process.exit(1);
  }
}
