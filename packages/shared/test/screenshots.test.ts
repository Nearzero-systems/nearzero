import { describe, expect, test } from "bun:test";
import {
  imageInfo,
  SCREENSHOT_MAX_BYTES,
  screenshotAnswerSchema,
  screenshotImage,
} from "../src/runner-screenshots.ts";

/** Screenshots of deployed sites (spec 43): what an image is, read from its own header. */

function bytes(length: number, parts: [number, number[] | string][]): Uint8Array {
  const out = new Uint8Array(length);
  for (const [at, part] of parts) {
    out.set(typeof part === "string" ? [...part].map((c) => c.charCodeAt(0)) : part, at);
  }
  return out;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

describe("imageInfo", () => {
  test("PNG: the IHDR chunk's width and height", () => {
    const png = bytes(33, [
      [0, PNG_SIGNATURE],
      [12, "IHDR"],
      [16, [0, 0, 0x02, 0x80, 0, 0, 0x01, 0x90]],
    ]);
    expect(imageInfo(png)).toEqual({ contentType: "image/png", width: 640, height: 400 });
  });

  test("JPEG: the first start of frame, past the other markers", () => {
    const jpeg = bytes(40, [
      [0, [0xff, 0xd8]],
      // APP0, 16 bytes long.
      [2, [0xff, 0xe0, 0x00, 0x10]],
      // SOF0: length 17, precision 8, height 400, width 640.
      [20, [0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x90, 0x02, 0x80]],
    ]);
    expect(imageInfo(jpeg)).toEqual({ contentType: "image/jpeg", width: 640, height: 400 });
  });

  test("WebP: lossy, lossless and extended", () => {
    const riff = (chunk: string, rest: [number, number[]][]) =>
      bytes(40, [[0, "RIFF"], [8, "WEBP"], [12, chunk], ...rest]);
    expect(imageInfo(riff("VP8 ", [[23, [0x9d, 0x01, 0x2a, 0x80, 0x02, 0x90, 0x01]]]))).toEqual({
      contentType: "image/webp",
      width: 640,
      height: 400,
    });
    const bits = 639 | (399 << 14);
    const lossless = [0x2f, bits & 0xff, (bits >> 8) & 0xff, (bits >> 16) & 0xff, bits >>> 24];
    expect(imageInfo(riff("VP8L", [[20, lossless]]))).toEqual({
      contentType: "image/webp",
      width: 640,
      height: 400,
    });
    expect(imageInfo(riff("VP8X", [[24, [0x7f, 0x02, 0x00, 0x8f, 0x01, 0x00]]]))).toEqual({
      contentType: "image/webp",
      width: 640,
      height: 400,
    });
  });

  test("anything else is no image: text, a GIF, a cut off header, a zero size", () => {
    expect(imageInfo(new TextEncoder().encode("<html>hello</html>"))).toBeNull();
    expect(imageInfo(bytes(40, [[0, "GIF89a"]]))).toBeNull();
    expect(imageInfo(new Uint8Array(PNG_SIGNATURE))).toBeNull();
    expect(
      imageInfo(
        bytes(33, [
          [0, PNG_SIGNATURE],
          [12, "IHDR"],
        ]),
      ),
    ).toBeNull();
    expect(imageInfo(new Uint8Array())).toBeNull();
  });
});

describe("the screenshot command's answer and image", () => {
  test("the image is the runner's own version's", () => {
    expect(screenshotImage("1.4.6")).toBe("ghcr.io/nearzero-systems/nearzero-shot:1.4.6");
  });

  test("an answer carries at most the size limit, in base64", () => {
    const answer = { contentType: "image/webp", data: "AAAA", width: 640, height: 400 };
    expect(screenshotAnswerSchema.safeParse(answer).success).toBe(true);
    const tooBig = "A".repeat(Math.ceil(SCREENSHOT_MAX_BYTES / 3) * 4 + 4);
    expect(screenshotAnswerSchema.safeParse({ ...answer, data: tooBig }).success).toBe(false);
    expect(screenshotAnswerSchema.safeParse({ ...answer, contentType: "image/gif" }).success).toBe(
      false,
    );
  });
});
