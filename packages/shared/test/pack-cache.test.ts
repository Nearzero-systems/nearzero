import { describe, expect, test } from "bun:test";
import {
  isNearzeroPackCache,
  NEARZERO_PACK_CACHE,
  packCacheApp,
  packVolumeText,
} from "../src/index.ts";

/**
 * The buildpacks caches pack named itself for Nearzero's images (spec 32.24, 32.10, 32.28f): only
 * the launch caches pack 0.40 named for `nearzero/<app name>:<8 hex>` match, never a person's own
 * pack caches, and they are Nearzero's only for an app Nearzero ran there.
 */

describe("Nearzero's own pack-named caches", () => {
  test("pack's launch caches for Nearzero's images match", () => {
    for (const name of [
      "pack-cache-nearzero_web-abc123_1a2b3c4d-0123456789ab.launch",
      // pack spells aux, com, con, lpt, nul and prn with underscores.
      "pack-cache-nearzero_shop-c_o_nsole-x1y2z3_deadbeef-ba9876543210.launch",
    ]) {
      expect({ name, ours: isNearzeroPackCache(name) }).toEqual({ name, ours: true });
    }
  });

  test("32.28f: only launch caches: Nearzero's runners never made build or kaniko ones", () => {
    for (const name of [
      "pack-cache-nearzero_web-abc123_1a2b3c4d-0123456789ab.build",
      "pack-cache-nearzero_web-abc123_1a2b3c4d-0123456789ab.kaniko",
    ]) {
      expect({ name, ours: isNearzeroPackCache(name) }).toEqual({ name, ours: false });
      expect({ name, ours: isNearzeroPackCache(name, "web-abc123") }).toEqual({
        name,
        ours: false,
      });
    }
  });

  test("32.28f: a matching name is Nearzero's only for an app Nearzero ran there", () => {
    const apps = ["web-abc123", "shop-console-x1y2z3"];
    expect(packCacheApp("pack-cache-nearzero_web-abc123_1a2b3c4d-0123456789ab.launch", apps)).toBe(
      "web-abc123",
    );
    expect(
      packCacheApp("pack-cache-nearzero_shop-c_o_nsole-x1y2z3_deadbeef-ba9876543210.launch", apps),
    ).toBe("shop-console-x1y2z3");
    // Named like Nearzero's, for an app it doesn't know: not taken for Nearzero's.
    expect(packCacheApp("pack-cache-nearzero_blog-q1w2e3_0badf00d-00112233aabb.launch", apps)).toBe(
      null,
    );
    expect(packCacheApp("pack-cache-nearzero_web-abc123_1a2b3c4d-0123456789ab.launch", [])).toBe(
      null,
    );
    expect(packCacheApp("pack-cache-myapp_latest-0123456789ab.launch", ["myapp"])).toBe(null);
  });

  test("a person's own pack caches, and anything else, never match", () => {
    for (const name of [
      "pack-cache-myapp_latest-0123456789ab.launch",
      "pack-cache-myapp-1a2b3c4d-0123456789ab.launch",
      // A Docker Hub name without an organisation is library/<name>.
      "pack-cache-library_nearzero_latest-0123456789ab.launch",
      // nearzero/<name> with a tag Nearzero never gives (not the deployment's 8 hex digits).
      "pack-cache-nearzero_web_latest-0123456789ab.launch",
      "pack-cache-nearzero_web_1a2b3c4d-0123456789ab.cache",
      "pack-cache-nearzero_web_1a2b3c4d-0123456789a.launch",
      "pack-cache-nearzero__1a2b3c4d-0123456789ab.launch",
      "pack-cache-nearzero_Web_1a2b3c4d-0123456789ab.launch",
      "nearzero-pack-web-abc123-launch",
      "my-pack-cache-nearzero_web_1a2b3c4d-0123456789ab.launch",
      "pack-cache-nearzero_web_1a2b3c4d-0123456789ab.launch.old",
    ]) {
      expect({ name, ours: isNearzeroPackCache(name) }).toEqual({ name, ours: false });
    }
  });

  test("for one app, only the caches of its own image", () => {
    const ours = "pack-cache-nearzero_web-abc123_1a2b3c4d-0123456789ab.launch";
    expect(isNearzeroPackCache(ours, "web-abc123")).toBe(true);
    // Another app whose name starts the same, or ends the same.
    expect(isNearzeroPackCache(ours, "web-abc12")).toBe(false);
    expect(isNearzeroPackCache(ours, "eb-abc123")).toBe(false);
    expect(
      isNearzeroPackCache(
        "pack-cache-nearzero_web-abc123x_1a2b3c4d-0123456789ab.launch",
        "web-abc123",
      ),
    ).toBe(false);
    // The app's name as pack writes it.
    expect(
      isNearzeroPackCache(
        "pack-cache-nearzero_shop-c_o_nsole-x1y2z3_deadbeef-ba9876543210.launch",
        "shop-console-x1y2z3",
      ),
    ).toBe(true);
    expect(isNearzeroPackCache("pack-cache-myapp_latest-0123456789ab.launch", "myapp")).toBe(false);
  });

  test("pack's spelling of reserved names, overlapping ones included", () => {
    expect(packVolumeText("console")).toBe("c_o_nsole");
    expect(packVolumeText("a-comprnaux")).toBe("a-c_o_mp_r_na_u_x");
    // con and nul share their n; nul and lpt their l.
    expect(packVolumeText("conulpt")).toBe("c_o_n_u_l_p_t");
    expect(packVolumeText("web-abc123")).toBe("web-abc123");
  });

  test("the pattern is a plain extended regular expression the uninstaller can use", () => {
    expect(NEARZERO_PACK_CACHE.flags).toBe("");
    expect(NEARZERO_PACK_CACHE.source).toMatch(/^\^pack-cache-nearzero_.*\$$/);
  });
});
