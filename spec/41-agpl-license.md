# 41. The license moves to AGPL 3.0 (2026-12-16)

The owner's decision after 1.4.4: Nearzero is licensed under the GNU Affero General Public License, version 3 only (SPDX `AGPL-3.0-only`), instead of the Apache License 2.0.

Every commit in the repository is by Nearzero Systems and no outside pull request was merged, so the copyright holder relicenses the whole codebase. The bundled third-party packages and builders keep their own licenses (MIT, Apache-2.0, BSD, ISC, 0BSD, MPL-2.0, OFL-1.1), all of which may be combined with AGPL 3.0 code; THIRD_PARTY_NOTICES still lists them.

- `LICENSE` is the plain AGPL 3.0 text, with nothing before it, so code hosts detect it (25, D2).
- `NOTICE` has the copyright, the AGPL notice and warranty disclaimer, and says that releases up to and including 1.4.4 were published under Apache 2.0 and stay under it.
- Every `package.json` says `"license": "AGPL-3.0-only"`, the image's `org.opencontainers.image.licenses` label says the same, and THIRD_PARTY_NOTICES opens with the new license.
- README, CONTRIBUTING (contributions are under the project's license), and specs 01 and 25 say AGPL 3.0.
- nearzero.dev says AGPL 3.0 wherever it said Apache 2.0 about Nearzero (the footer, the homepage comparison, the alternatives and versus pages, the FAQ, the structured data). Other products' licenses there are unchanged.

What it means for people running Nearzero: using, changing and self-hosting it stays free. Anyone who offers a changed version to others, including over a network, must offer those users the changed source under AGPL 3.0 (section 13).

## Acceptance

GitHub detects the repository's license as AGPL-3.0; `bun scripts/notices/build.ts --check`, lint and the unit tests pass; `git grep -i "apache"` finds Apache 2.0 named as Nearzero's license only where history is described (NOTICE, README, specs 01, 25 and 41).
