# syntax=docker/dockerfile:1
#
# The screenshot image (spec 43): ghcr.io/nearzero-systems/nearzero-shot:<version>, the browser
# Nearzero's runners take screenshots of deployed sites with. Chromium, fonts for Latin, CJK and
# emoji text, and container/shot/shot.ts, which opens one address, waits for the page to settle
# and writes the image (WebP) to standard output. A runner runs the image of its own version,
# locked down (runner/src/screenshots/handlers.ts): no capabilities, no new privileges, this
# image's unprivileged user, a read-only root with a small /tmp, memory, process and CPU limits,
# a hard timeout, and only the app's own network.
#
#   docker build -f container/shot/Dockerfile -t nz1-nearzero-shot:dev .
#   docker run --rm --read-only --tmpfs /tmp nz1-nearzero-shot:dev https://example.com/ > shot.webp
#
# The release builds it for amd64 and arm64 next to the main image (.github/workflows/release.yml).

ARG BUN_VERSION=1.3.10

# ---------------------------------------------------------------------------------------------
# The entry point, bundled: it uses only Bun and Node's own modules.
FROM oven/bun:${BUN_VERSION}-alpine AS build
WORKDIR /src
COPY container/shot/shot.ts ./shot.ts
RUN bun build shot.ts --target=bun --outdir=/out

# ---------------------------------------------------------------------------------------------
FROM oven/bun:${BUN_VERSION}-alpine

ARG VERSION=1.4.10
ARG REVISION=unknown
ARG SOURCE=https://github.com/Nearzero-systems/nearzero

LABEL org.opencontainers.image.title="Nearzero screenshots" \
      org.opencontainers.image.description="The browser Nearzero takes screenshots of deployed sites with" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.source="${SOURCE}" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      dev.nearzero.managed="true" \
      dev.nearzero.component="shot"

# A dedicated unprivileged account (the runner passes the same --user). Fonts: Noto for Latin,
# Greek, Cyrillic and most other scripts, Noto CJK for Chinese, Japanese and Korean, Noto Color
# Emoji, and Liberation, which matches the widths of Arial, Times New Roman and Courier New. The
# font cache is built here, since the root is read-only when it runs.
RUN addgroup -S -g 10001 nearzero \
 && adduser -S -D -H -u 10001 -G nearzero -h /nonexistent -s /sbin/nologin nearzero \
 && apk add --no-cache chromium font-noto font-noto-cjk font-noto-emoji font-liberation \
 && fc-cache -f \
 && rm -rf /root/.bun/install/cache

WORKDIR /app
COPY --from=build /out/shot.js /app/shot.js
# Nearzero's license and notice, and the third-party notices, whose section 4 covers this image.
COPY LICENSE NOTICE THIRD_PARTY_NOTICES /app/

# Everything it writes goes to /tmp (the browser's profile, caches), the one writable place.
ENV HOME=/tmp \
    XDG_CONFIG_HOME=/tmp/.config \
    XDG_CACHE_HOME=/tmp/.cache \
    BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 \
    NODE_ENV=production

USER nearzero:nearzero

# nearzero-shot <address> [width] [height] [scale]: the image on standard output; exit code 2 for
# bad arguments, 3 when the address doesn't answer, 4 when the page took too long.
ENTRYPOINT ["bun", "--no-install", "/app/shot.js"]
