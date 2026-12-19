# 43. Screenshots of deployed sites (2026-12-19)

The owner's request after 1.4.5: each deployed app shows a small picture of itself, the way other hosting consoles show a thumbnail of every deploy. This file covers taking, keeping and serving the pictures; the console's cards that show them are their own change.

A screenshot is a nicety. Nothing about it ever fails or slows a deploy, alerts anyone, or changes the app.

## 43.1 When one is taken

- **A few seconds after a deploy of an application goes live** (5 seconds): Deploy, Redeploy, Rollback, a push, a deploy webhook, the Agent, a pull request preview's deploy and the health watch's fresh container all count. `finishDeployment` queues it once the deployment is active, after the deploy is done.
- **Never for databases or Compose stacks.**
- **A newer deploy wins:** a capture of the same service still waiting is dropped when the next one is queued. A capture already running keeps its image only while its deployment is still the live one when it ends; otherwise it keeps nothing.
- **The job:** `screenshots.capture` with `{ serviceId, deploymentId }`, one attempt, on a lane group of its own, `screenshot`, with 2 lanes, so captures never take a lane from deploys, backups or anything else.
- **Only the newest is kept,** one per service, in place of the one before. It goes when the service goes.

## 43.2 How the runner takes it

The control plane sends `site.screenshot { serviceId, container, port }` to the runner of the deployment's server: the deployment's container and the app's service port.

- **Checked first:** the container carries `dev.nearzero.service=<serviceId>`, is running, and has an address on `nearzero-edge`. Anything else is refused, and no browser starts.
- **The browser** is a container of Nearzero's screenshot image (43.3) of the runner's own version, run with:
  - `--rm`, `--pull never` (the runner pulls it itself first), a name `nearzero-shot-<12 hex>`;
  - `--network nearzero-edge`: only the network the app and the router share, never the host's;
  - `--read-only` with `--tmpfs /tmp` (256 MB, noexec, nosuid, nodev), the only place it writes;
  - `--cap-drop ALL`, `--security-opt no-new-privileges`, `--user 10001:10001`;
  - `--memory 512m --memory-swap 512m`, `--pids-limit 256`, `--cpus 1`;
  - `--log-driver none`, since the image comes out on standard output;
  - `--env NEARZERO_SHOT_PIN=<address>`: the app's address on `nearzero-edge` as the runner checked it;
  - the labels `dev.nearzero.managed=true`, `dev.nearzero.component=shot` and `dev.nearzero.edition=1`, so cleanup, uninstall and server lists know it, and never a service's label.
- **It opens `http://<container>:<port>/`,** over plain HTTP on the private network: it needs no domain, no certificate and no router, and works the same for previews. The page sees the container's name as its host, and the name is connected to the pinned address, never to wherever it points at the time.
- **The page reaches only the app and the public internet.** The browser shares a network with the router, other apps, their databases and, on the Nearzero host, the control plane, and it runs scripts nobody checked (an ad, a stored script). So every connection it makes goes through the image's gate (43.3): the app's own host and port, and public addresses on ports 80 and 443, pass; this machine, private, shared and link-local addresses (cloud metadata), multicast and reserved ranges are refused. Other ports of public addresses are refused too: a server's own public address is often on its network card, and a port the provider's firewall closes would otherwise be open to the page, since a connection from the server itself never meets that firewall. A page that loads something from a public host on another port shows without it. Pages that load fonts, images or scripts from the internet still show them; a page that redirects to its public domain is opened there, through the router and its Firewall, like any visitor.
- **The picture:** a 1280 by 800 window drawn at half scale, so a 640 by 400 WebP, usually well under 100 KB. The runner reads at most 2 MB of it; past that, or after 30 seconds, it kills the browser and removes its container. The runner reads the type and size from the image's own header and refuses anything that isn't PNG, JPEG or WebP.
- **One at a time on a server,** in the order asked. Browser containers a stopped runner left behind (by their label) are removed before the next one starts, once they are older than a shot can take (another runner on the same Docker may be taking one). A command cancelled before its turn starts no browser, and a cancelled pull doesn't count as a failed one.
- **The browser's standard error:** only its last 4 KB are read, for the reason on its last line.
- **A runner from before 43** answers `unsupported`, and nothing changes.

## 43.3 The image

- `ghcr.io/nearzero-systems/nearzero-shot:<version>`, built from `container/shot/Dockerfile` by every release for amd64 and arm64, next to the main image (`.github/workflows/release.yml`: `shot-image`, then `shot-image-tag`, which waits for the notices check and checks both architectures are there; publishing waits for it).
- Alpine with Bun, Chromium, and fonts: Noto, Noto CJK, Noto Color Emoji, and Liberation (the widths of Arial, Times New Roman and Courier New). Its own unprivileged user, 10001. The font cache is built into the image.
- **The entry point** is `container/shot/shot.ts`, bundled: `nearzero-shot <address> [width] [height] [scale]`. It starts Chromium headless, drives it over the DevTools protocol on a loopback port, and waits until the page's network is idle (then half a second for the last paint), or 4 seconds after the load event, or 20 seconds at most. It writes the image to standard output. Exit codes: 2 for bad arguments (only http and https), 3 when the address doesn't answer (with Chromium's reason, like `net::ERR_CONNECTION_REFUSED`), 4 when the page took too long.
- **Chromium's own sandbox is off** (`--no-sandbox`): it needs kernel rights the container is built not to give. The container is the sandbox (43.2). Chromium also refuses DevTools connections from pages, so a page can't reach the protocol.
- **The gate:** a SOCKS5 proxy in `shot.ts` on 127.0.0.1, which Chromium uses for every connection, this machine included (`--proxy-server=socks5://…`, `--proxy-bypass-list=<-loopback>`). It looks names up itself (`--host-resolver-rules` keeps Chromium from looking up any) and connects to the address it checked, so a name can't change between the check and the connection. It carries the page's own host and port to `NEARZERO_SHOT_PIN`, and anything else only to a public address on port 80 or 443. WebRTC goes only through the proxy, which carries no UDP, and QUIC is off. The app's port is allowed even where Chromium refuses it by default (`--explicitly-allowed-ports`). What remains is the browser itself: a page that broke out of Chromium would be in a container without rights, on that network, until the 30 seconds are up.
- **First use pulls it,** and the runner records it so uninstalling Nearzero removes it. Until a release publishes the image of a runner's version (a development build, or a release still on its way), the pull fails, there is no screenshot, and the runner doesn't try that image again for 15 minutes.
- **Third party notices:** section 4 of THIRD_PARTY_NOTICES names the image, its base and the packages its Dockerfile adds, read from the Dockerfile by `scripts/notices/build.ts`. The image carries LICENSE, NOTICE and THIRD_PARTY_NOTICES in `/app`.

## 43.4 When it fails

Each of these logs one line on the control plane ("screenshot not taken" with the reason) and keeps the screenshot the service had, or none:

- the runner is offline, older than 43, or can't pull the image;
- the app doesn't answer HTTP on its service port (a worker, or an app listening elsewhere);
- the page runs past its time, or the image is too big;
- the answer isn't an image;
- the deployment stopped being the live one meanwhile.

The job ends as succeeded either way: no retry, no failed job, no notification.

## 43.5 Storage and API

- **Migration 1000,** `service_screenshot`: `service_id` (the key; removed with its service), `deployment_id` (the deploy it shows; null once retention removes that deployment), `content_type` (`image/png`, `image/jpeg` or `image/webp`), `bytes` (1 byte to 2 MB), `width`, `height` (at most the 1280 by 800 window: a bigger picture is refused, so no viewer decodes a giant one), `taken_at`.
- **`GET /services/:id/screenshot`** answers the image with its type, for whoever may see the service; a preview's, for whoever sees its app (`AccessTarget.previewOf`). Someone who may not see it gets 404, as for a service that doesn't exist; so does a service with no screenshot yet. Never publicly cacheable:
  - with `?v=<anything>`: `Cache-Control: private, max-age=31536000, immutable`, since the console puts `takenAt` there and each new screenshot gets a new address;
  - without: `Cache-Control: private, no-cache` and an `ETag`; `If-None-Match` with it answers 304.
  - Always `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'`.
- **`screenshot: { takenAt, width, height } | null`** on every `ServiceView` the projects API answers (a service's page, an environment's list, after a change) and on every `PreviewView`, from the preview's own service. The console shows `<img src="/api/v1/services/<id>/screenshot?v=<takenAt>">`.

**Acceptance (43)**
- **Control:**
  - A live deploy of an app queues a capture 5 seconds later; the deploy doesn't wait for it. Run, it sends the deployment's container and the service port, stores the image, and the service's page, the environment's list and a change's answer carry `screenshot`.
  - The image endpoint answers the bytes with their type, `private, no-cache` and an ETag without `v`, 304 for the same ETag, and `private, max-age=31536000, immutable` with `v`.
  - The next deploy's screenshot replaces it; one row per service, gone with the service.
  - A newer deploy drops the capture still waiting; a capture of a deployment no longer live keeps nothing.
  - A database's deploy queues nothing.
  - A runner that answers `unsupported`, fails, times out, answers nothing or answers bytes that aren't an image changes nothing: the deploy stays live, the job succeeded on its one attempt, and the old screenshot stays.
  - A member who can't see the service gets 404; one given the service gets the image; signed out gets 401; the owner in another workspace gets 404.
  - A preview's live deploy is captured; the Previews tab shows its screenshot; a member given only the app sees the preview's image, one without doesn't.
- **Runner (Docker faked):**
  - The exact `docker run` arguments of 43.2, the image of the runner's version, pulled once and recorded, and leftovers removed first.
  - A browser past its time is killed and its container removed, in well under the time a hanging page would take.
  - Output past the size limit is cut off and its container removed.
  - A container that isn't the service's, isn't running, isn't on `nearzero-edge` or doesn't exist starts no browser.
  - A failed pull isn't tried again at once.
  - Two shots at once run one after the other.
- **Image (local Chrome against local pages, before the release builds the image):** a static page, a page whose fetch never ends, a page that renders after a fetch, a 500 page, a refused port, a name that doesn't resolve, and an ftp address give the exit codes of 43.3 and a 640 by 400 WebP where there is a page.
- **Open:**
  - The image is built only by a release. Building and running it in Docker is checked when the first release with 43 publishes it.
  - The page sees the container's name as its host, over HTTP: an app that only answers its public hostname, or sends plain HTTP to HTTPS, shows that answer or none.
  - The daily Docker cleanup (9.4) and Clean up now (36) remove unused images, and the screenshot image is unused between shots: the first screenshot after a cleanup pulls it again.
