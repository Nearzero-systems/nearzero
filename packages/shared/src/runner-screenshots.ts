import { z } from "zod";

/**
 * Screenshots of deployed sites (spec 43). A new command kind of the runner protocol
 * (runner-protocol.ts spreads it into its list), so an older runner answers it with
 * "unsupported" and the control plane keeps the screenshot it had.
 *
 * `site.screenshot` opens an app at its container name and port, over plain HTTP on the
 * private network apps and the router share, in a browser container of Nearzero's own image,
 * and answers the image. The runner checks the container is the service's and on that network,
 * runs the browser with no rights beyond reaching that network, and stops it after
 * `SCREENSHOT_TIMEOUT_MS`.
 */

/** The browser image's repository; its tag is the runner's own version (release.yml builds it). */
export const SCREENSHOT_IMAGE_REPOSITORY = "ghcr.io/nearzero-systems/nearzero-shot";

/** The browser image a runner of this version runs. */
export function screenshotImage(version: string): string {
  return `${SCREENSHOT_IMAGE_REPOSITORY}:${version}`;
}

/**
 * The browser window: 1280 by 800 CSS pixels, drawn at half scale, so the image is 640 by 400
 * (sharp at the size the console shows it, and small).
 */
export const SCREENSHOT_WINDOW = { width: 1280, height: 800, scale: 0.5 } as const;

/**
 * The largest picture kept, in pixels: the window at full scale. The browser makes half of it;
 * a bigger one (a tiny file that says it is huge) would make every viewer decode a giant bitmap.
 */
export const SCREENSHOT_MAX_SIZE = {
  width: SCREENSHOT_WINDOW.width,
  height: SCREENSHOT_WINDOW.height,
} as const;

/** The most an image may weigh; the runner stops reading past it, the database refuses it. */
export const SCREENSHOT_MAX_BYTES = 2 * 1024 * 1024;

/** How long one browser container may run before the runner kills and removes it. */
export const SCREENSHOT_TIMEOUT_MS = 30_000;

export const SCREENSHOT_CONTENT_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export type ScreenshotContentType = (typeof SCREENSHOT_CONTENT_TYPES)[number];

/** A container name as Docker allows it. */
const containerName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/);

export const screenshotCommandSchemas = {
  "site.screenshot": z.object({
    /** The service the container must belong to (its label), so nothing else is opened. */
    serviceId: z.string().min(1).max(128),
    container: containerName,
    port: z.number().int().min(1).max(65535),
  }),
} as const;

export type ScreenshotCommandKind = keyof typeof screenshotCommandSchemas;

/** What `site.screenshot` answers: the image in base64, with what it is. */
export const screenshotAnswerSchema = z.object({
  contentType: z.enum(SCREENSHOT_CONTENT_TYPES),
  data: z
    .string()
    .min(1)
    .max(Math.ceil(SCREENSHOT_MAX_BYTES / 3) * 4),
  width: z.number().int().min(1).max(SCREENSHOT_MAX_SIZE.width),
  height: z.number().int().min(1).max(SCREENSHOT_MAX_SIZE.height),
});
export type ScreenshotAnswer = z.infer<typeof screenshotAnswerSchema>;

/** The screenshot a service and a preview show in the API; null before the first one. */
export interface ScreenshotView {
  takenAt: string;
  width: number;
  height: number;
}

export interface ImageInfo {
  contentType: ScreenshotContentType;
  width: number;
  height: number;
}

/**
 * What the bytes are (PNG, JPEG or WebP, by their own header, never by what anyone said) and
 * their size in pixels; null for anything else.
 */
export function imageInfo(bytes: Uint8Array): ImageInfo | null {
  const at = (i: number) => bytes[i] ?? 0;
  const be16 = (i: number) => (at(i) << 8) | at(i + 1);
  const le16 = (i: number) => at(i) | (at(i + 1) << 8);
  const le24 = (i: number) => at(i) | (at(i + 1) << 8) | (at(i + 2) << 16);
  const text = (i: number, n: number) => String.fromCharCode(...bytes.subarray(i, i + n));
  const sized = (contentType: ScreenshotContentType, width: number, height: number) =>
    width > 0 && height > 0 ? { contentType, width, height } : null;

  // PNG: the signature, then the IHDR chunk with width and height.
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length >= 24 && png.every((byte, i) => at(i) === byte) && text(12, 4) === "IHDR") {
    const width = ((at(16) << 24) >>> 0) + (at(17) << 16) + (at(18) << 8) + at(19);
    const height = ((at(20) << 24) >>> 0) + (at(21) << 16) + (at(22) << 8) + at(23);
    return sized("image/png", width, height);
  }

  // JPEG: walk the markers to the first start of frame.
  if (bytes.length >= 4 && at(0) === 0xff && at(1) === 0xd8) {
    let i = 2;
    while (i + 9 < bytes.length) {
      if (at(i) !== 0xff) return null;
      const marker = at(i + 1);
      if (marker === 0xff) {
        i++;
        continue;
      }
      const isFrame =
        marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isFrame) return sized("image/jpeg", be16(i + 7), be16(i + 5));
      if (marker === 0xd9 || marker === 0xda) return null;
      i += 2 + be16(i + 2);
    }
    return null;
  }

  // WebP: a RIFF file whose first chunk is lossy (VP8), lossless (VP8L) or extended (VP8X).
  if (bytes.length >= 30 && text(0, 4) === "RIFF" && text(8, 4) === "WEBP") {
    const chunk = text(12, 4);
    if (chunk === "VP8 " && at(23) === 0x9d && at(24) === 0x01 && at(25) === 0x2a) {
      return sized("image/webp", le16(26) & 0x3fff, le16(28) & 0x3fff);
    }
    if (chunk === "VP8L" && at(20) === 0x2f) {
      const bits = (at(21) | (at(22) << 8) | (at(23) << 16) | (at(24) << 24)) >>> 0;
      return sized("image/webp", (bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
    if (chunk === "VP8X") return sized("image/webp", le24(24) + 1, le24(27) + 1);
  }
  return null;
}
