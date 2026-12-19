/**
 * Screenshots of deployed sites (spec 43): taken on the app's own server after each successful
 * deploy and served by the control plane at `GET /services/:id/screenshot`. A service or preview
 * view carries `screenshot: { takenAt, width, height } | null`; the address names `takenAt`, so a
 * new screenshot is a new address and the browser may keep each one for good.
 */

export interface Screenshot {
  takenAt: string;
  width: number;
  height: number;
}

/** The sample picture for `?sample` on a development server. */
export const SAMPLE_SCREENSHOT = "/sample/site-shot.svg";

/** A view's screenshot, read loosely so views from older control planes (without it) work. */
export function screenshotOf(view: unknown): Screenshot | null {
  if (!view || typeof view !== "object") return null;
  const shot = (view as { screenshot?: unknown }).screenshot;
  if (!shot || typeof shot !== "object") return null;
  const { takenAt, width, height } = shot as Partial<Screenshot>;
  if (typeof takenAt !== "string") return null;
  return {
    takenAt,
    width: typeof width === "number" ? width : 1280,
    height: typeof height === "number" ? height : 800,
  };
}

/**
 * Where the browser loads a service's screenshot; null when it has none. The development sample
 * (`?sample`) has no real services, so it shows the sample picture instead.
 */
export function screenshotUrl(
  serviceId: string | null | undefined,
  view: unknown,
  sample = false,
): string | null {
  const shot = screenshotOf(view);
  if (!serviceId || !shot) return null;
  if (sample) return SAMPLE_SCREENSHOT;
  return `/api/v1/services/${encodeURIComponent(serviceId)}/screenshot?v=${encodeURIComponent(shot.takenAt)}`;
}

/**
 * A service's screenshot on its Overview and the services page: applications only. `?sample` on
 * a development server shows the sample picture on every application, to design against.
 */
export function serviceShotUrl(service: { id: string; kind: string }, url: URL): string | null {
  if (service.kind !== "application") return null;
  // Spelled out so a production build drops the sample entirely.
  if (import.meta.env.DEV && url.searchParams.has("sample")) return SAMPLE_SCREENSHOT;
  return screenshotUrl(service.id, service);
}
