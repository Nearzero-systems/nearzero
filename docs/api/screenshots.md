# Screenshots API (spec 43)

A small picture of every deployed app, taken by the app's runner a few seconds after each deploy of it goes live, and kept as the service's newest screenshot. The console shows it on the app's card and on each pull request preview. Schemas are in `packages/shared/src/runner-screenshots.ts`.

Conventions (errors, the session cookie) are those of [`identity.md`](identity.md). A screenshot never fails or slows a deploy and never alerts anyone.

**Who may see it.** Whoever may see the service (`service.see`). A pull request preview's screenshot: whoever may see its app ([`previews.md`](previews.md)).

## Shapes

```ts
interface ScreenshotView {
  takenAt: string;   // when it was taken; the console puts it in the image's address
  width: number;     // in pixels: 640 by 400 for a 1280 by 800 window drawn at half scale
  height: number;
}

// On every ServiceView the projects API answers (projects.md), and on every PreviewView (previews.md):
screenshot: ScreenshotView | null;   // null before the first one, and always for databases and Compose
```

## Endpoint

`GET /services/:id/screenshot` answers the newest screenshot's bytes with their type: `image/webp` from this version's runners, or `image/png` or `image/jpeg`. 404 "This service has no screenshot yet." when there is none, and the same 404 as for a service that doesn't exist to someone who may not see it.

| Asked as | `Cache-Control` |
| --- | --- |
| `?v=<anything>` (the console uses `takenAt`) | `private, max-age=31536000, immutable`: a new screenshot gets a new address |
| without `v` | `private, no-cache`, with an `ETag`; `If-None-Match` with that tag answers 304 |

It is never publicly cacheable. Every answer also carries `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'`.

The console shows it as `<img src="/api/v1/services/<id>/screenshot?v=<takenAt>">`.

## When one is taken

- `finishDeployment` (`apps/control/src/deploys/queue.ts`) queues a `screenshots.capture` job 5 seconds after a deploy of an application goes live, previews included. Databases and Compose stacks get none.
- Queuing one drops the capture of the same service still waiting. A capture that runs keeps its image only while its deployment is still the live one.
- The job runs on its own lane group, `screenshot` (2 lanes), with one attempt. It sends `site.screenshot { serviceId, container, port }` ([`../runner-protocol.md`](../runner-protocol.md)) to the deployment's runner, checks the answer is an image by its own header (at most 2 MB), and stores it in place of the one before (`service_screenshot`, migration 1000; removed with the service).
- **Quiet when it fails:** an offline or older runner (`unsupported`), an image that can't be pulled, an app that doesn't answer HTTP, a page that takes over 30 seconds, an answer that isn't an image. Each logs "screenshot not taken" with the reason, keeps the previous screenshot, and ends the job as succeeded.

## How the runner takes it

The runner checks the container carries `dev.nearzero.service=<serviceId>`, is running and is on `nearzero-edge`, then runs a browser container that opens `http://<container>:<port>/` over plain HTTP on that network: it reaches only what the app itself can reach, and needs no domain or certificate.

The browser runs a page nobody checked, so its container gets nothing beyond that network:

| Option | Why |
| --- | --- |
| `--network nearzero-edge` | the app's own network, never the host's |
| `--read-only`, `--tmpfs /tmp:rw,noexec,nosuid,nodev,size=256m` | nothing written outside a small /tmp |
| `--cap-drop ALL`, `--security-opt no-new-privileges`, `--user 10001:10001` | no rights, an unprivileged user |
| `--memory 512m --memory-swap 512m`, `--pids-limit 256`, `--cpus 1` | a page can't take the server's memory, processes or CPU |
| `--rm`, `--log-driver none` | nothing kept after it ends |
| labels `dev.nearzero.managed=true`, `dev.nearzero.component=shot`, `dev.nearzero.edition=1` | cleanup, uninstall and server lists know it |
| `--env NEARZERO_SHOT_PIN=<address>` | the app's address on `nearzero-edge`, as the runner checked it: the container's name is connected there |

After 30 seconds, or past 2 MB of output, the runner kills the browser and removes its container. Shots on one server run one at a time; leftovers of a stopped runner, older than a shot can take, are removed before the next.

Chromium's own sandbox is off (`--no-sandbox`) because it needs kernel rights this container is built not to give: the container is the sandbox.

The page reaches only the app and the public internet. Every connection Chromium makes goes through a gate in the image (a SOCKS5 proxy on its loopback): the app's own host and port go to the pinned address, anything else only to a public one on port 80 or 443. This machine, private, shared and link-local addresses (cloud metadata), multicast and reserved ranges are refused, and so are a public address's other ports, so a script on the page can't reach the router's private side, other apps, their databases, the control plane or the server's own other ports. The gate looks names up itself and connects to the address it checked; WebRTC can't go around it and QUIC is off.

## The image

`ghcr.io/nearzero-systems/nearzero-shot:<version>`, the same version as the runner that runs it, built by every release for amd64 and arm64 from `container/shot/Dockerfile`: Alpine with Bun, Chromium and fonts for Latin, CJK and emoji text (Noto, Noto CJK, Noto Color Emoji, Liberation), an unprivileged user, and `container/shot/shot.ts` as its entry point:

```
nearzero-shot <address> [width] [height] [scale]   # http or https only; defaults 1280 800 0.5
```

It waits for the page's network to go idle (or 4 seconds after the load event, 20 seconds at most), writes a WebP to standard output, and exits 0; 2 for bad arguments, 3 when the address doesn't answer, 4 when the page took too long.

The runner pulls it on first use and records it, so uninstalling Nearzero removes it. The daily Docker cleanup removes it like any unused image, and the next screenshot pulls it again. Until a release publishes the image of a runner's version, the pull fails and there is no screenshot; the runner tries that image again after 15 minutes. THIRD_PARTY_NOTICES, section 4, covers the image, which carries it in `/app`.

## Code map

`apps/control/src/screenshots/`: `capture.ts` (queueing, the job, storing), `records.ts` (the views' field, the image), `routes.ts` (the endpoint). Runner: `runner/src/screenshots/handlers.ts`. Image: `container/shot/`. Tests: `apps/control/test/screenshots.test.ts`, `runner/test/screenshots.test.ts`.
