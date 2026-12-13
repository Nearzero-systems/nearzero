# 36. Clean up a server now, stopped containers included (2026-12-13)

The owner's request after 1.4.0: each server's Overview needs the "Clean up now" button the Nearzero host has (32.41), and it should also remove containers that aren't running.

Nearzero keeps its own stopped containers on purpose, so this removes only stopped containers that Nearzero doesn't manage:
- Start starts again the containers of an app, database or Compose stack someone stopped.
- A deploy that fails keeps its stopped containers so their logs stay readable.
- A cancelled deploy starts the previous version's containers again.

## 36.1 Where it is

- **A server's Overview:** the Maintenance group has **Clean up now** beside its title, for people who may add and remove servers on that server, once the server is set up (Ready). It is the same as the host's.
- **The Nearzero host:** About Nearzero's host card keeps its button (32.41), and asks first the same way.

## 36.2 It asks first

Clicking it doesn't start anything. It shows what goes and what stays: inline under the Maintenance title in the server dialog, in its dialog on About Nearzero.

**Removed:**
- Images no container uses, as in 32.41. This includes old builds, earlier Nearzero versions, images pulled for builds, and unused images other software pulled.
- Docker's build cache and the app builder's cache. The next build of each app takes longer.
- **Stopped containers Nearzero doesn't manage.**
  - They are read from the server when the confirmation opens and listed by name, with their image and Docker's status ("Exited (0) 3 days ago").
  - A box above the list, "Remove these N stopped containers", is ticked. Untick it and they stay.
  - Their images then count as unused, so they go too.
  - Anything such a container saved outside a volume goes with it. The confirmation says so.
  - With none: "No stopped containers to remove."

**Kept:**
- Every running container.
- Every container Nearzero manages, running or stopped. Apps, databases and Compose stacks someone stopped start again as they were, and a failed deploy's containers keep their logs.
- Every volume and its data, including the volumes of removed containers. Docker's own anonymous volumes stay too.
- Versions kept for rollback, and Nearzero's own settings and logs.

**When the list can't be shown:**
- **A move from Nearzero 0.1.x isn't finalized:** going back to 0.1.x starts its stopped containers again, so no stopped container is removed on any server. The list is replaced by that sentence, and the cleanup still runs for images and build cache.
- **The list can't be read** (the server isn't connected): "Couldn't list the stopped containers: <reason>". The cleanup can still run for images and build cache.

**Which containers count:**
- Its state is exited, created or dead. Running, restarting, paused and removing containers never count.
- It has no `dev.nearzero.managed` label. Everything Nearzero creates carries it: apps, databases, Compose services, builds, tasks, backups and its own components.

## 36.3 What runs

- Confirmed, the console calls `POST /servers/:id/docker-cleanup/run` with `{ containers: [ids] }`: the listed ones, or none when the box is unticked. The same job as 32.41 runs: it waits for deploys on the server, and deploys wait for it.
- **Checked when it starts:**
  - The ids are read again from the server.
  - An id that isn't a stopped container Nearzero doesn't manage is refused with 400 "<name> isn't a stopped container Nearzero doesn't manage, so it stays. Open Clean up now again to see the list as it is now." Nothing starts.
  - With a move from 0.1.x open, ids are refused the same way.
  - At most 200 ids.
- **A cleanup is already waiting or running:**
  - Without containers, nothing new starts (32.41).
  - With containers: 409 "A Docker cleanup is already running on <server>. Try again when it ends."
- **On the server**, the runner handles the containers first, one at a time. It removes one only if, at that moment, it still exists, has no `dev.nearzero.managed` label and is exited, created or dead. It removes it without its volumes and never by force, so Docker itself refuses a running one. One that started, was removed or changed meanwhile stays, and the answer says why.
- Then the prune runs as in 32.41, so the removed containers' images go with the other unused images.
- **A runner from before 36** doesn't know the field and keeps every container. The answer then says nothing about containers, so the line under the switch says they stayed and to update the runner (32.25 updates it after an upgrade).
- The daily 23:50 cleanup is unchanged: it never removes containers.

## 36.4 What people see

- **While it runs:** the button says "Cleaning up…" and is disabled. A page or dialog opened meanwhile follows it.
- **When it ends**, a toast says what it freed and how many containers it removed: "Cleanup finished: freed 2.1 GB and removed 3 stopped containers."
  - When some stayed: "1 stopped container stayed: it started again."
  - When the runner is older: "Stopped containers stayed: update this server's runner, then clean up again."
- **The line under the switch** says the same, e.g. "Last cleanup 2 minutes ago freed 2.1 GB and removed 3 stopped containers."
- **Audit:** starting one records `server.docker-cleanup-started` with the names of the containers asked for (`containers`, empty when none).

## 36.5 API

- `GET /servers/:id/docker-cleanup/containers`, with the same rights as starting one (host: instance administrator). It answers `{ containers: [{ id, name, image, state, status, createdAt }], blocked: null | { reason: "move", message } }`, oldest first.
- `POST /servers/:id/docker-cleanup/run` takes an optional `{ containers: string[] }`. An empty body works as before.
- The cleanup view's `last` gains:
  - `removedContainers`: a number, or null when none were asked for;
  - `containersNote`: why some stayed, or null.
- The runner's `system.prune` takes `containers` (ids, at most 200). It answers with `removedContainers` (names) and `keptContainers` (`{ name, reason }`).

**Acceptance (36)**
- **Control:**
  - The list has only stopped containers without `dev.nearzero.managed`. A running container, a stopped app's container and a stopped Compose service's container are left out. Exited, created and dead unmanaged ones are in.
  - With a move open, the list is empty and says why.
  - A member is refused.
  - A managed or running id is refused at the start, and nothing starts.
  - Confirmed ids reach the runner before the prune.
  - A second start with containers while one waits is refused.
  - The view says how many were removed. A runner that answers without `removedContainers` leaves the note.
  - It is audited with the names.
- **Runner, real Docker (Docker-in-Docker):**
  - A stopped unmanaged container with a named and an anonymous volume, each holding a file, is removed. Both volumes and their files stay, and its image goes with the prune.
  - A stopped managed container stays.
  - A running unmanaged container asked for by id stays, with the reason.
  - An id that no longer exists stays, with the reason.
- **Browser:**
  - The server's Overview has Clean up now in Maintenance.
  - The confirmation lists the stopped containers. Cancel starts nothing.
  - With the box unticked, the containers stay.
  - Confirmed, the button says "Cleaning up…", then a toast says what was freed and removed, and the line under the switch follows.
  - The host's dialog lists them the same way.
