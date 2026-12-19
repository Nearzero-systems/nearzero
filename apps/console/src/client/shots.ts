/**
 * Screenshot frames (components/ui/SiteShot.astro, spec 43): a screenshot that fails to load
 * (removed since the page was drawn, or the control plane away) gives way to the frame's quiet
 * window outline instead of a broken image. Image errors don't bubble, so they are heard on the
 * way down.
 */
export function initShots(): void {
  document.addEventListener(
    "error",
    (event) => {
      const image = event.target;
      if (!(image instanceof HTMLImageElement) || !image.matches(".nz-shot-img")) return;
      image.closest("[data-shot]")?.classList.add("nz-shot--none");
      image.remove();
    },
    true,
  );
}
