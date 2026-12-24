# 42. Service pages, previews and the services list, redesigned (2026-12-19)

The owner's request after 1.4.5, with a screenshot of an app's Previews tab: a far better interface there, every button turned into a ⋯ menu with icons, a better preview page, and services that look like a modern hosting dashboard's projects, with the small rough edges fixed. Later the same day they asked for screenshots of deployed sites, as such dashboards show (spec 43), and decided: Visit stays as a button beside ⋯; the screenshots show on the service cards, on an app's Overview, and on preview pages and rows.

What each action does, who may use it and what it asks first are unchanged; this is how the pages look.

## 42.1 The title row: one button and ⋯

- **The heading follows the tab** (owner's request, 2026-12-22): the service's name on Overview, and the tab's name on the others ("Previews", "Settings", "Variables"…), as the browser tab's title already had it ("Previews · Order emails · Shop · Nearzero").

- **An application's or database's page** shows **Visit** (it opens the first hostname) or **Create URL** (an app or Compose service with no hostname, when one can be generated), and a **⋯** icon button with no box. The same on every width: there are no more buttons that hide on phones.
- **⋯ holds every other action, each with its icon,** in groups split by a line:
  1. Cancel deployment (close, red), while a deploy runs and the person may deploy.
  2. Deploy or Redeploy (rocket), and Compose's Reload (redeploy) (refresh).
  3. Start (play), Reload (refresh) and Stop (square, red).
  4. Terminal (a database's "Open Terminal").
  Each still asks "Confirm action" first (client/deploys.ts), with the same words as before.
- **Compose** keeps its Deploy Settings panel (spec 7.2): its controls, the Autodeploy switch among them, are the page's first section, not a title row.
- **Changes waiting** (spec 32.27c): ⋯ carries a small blue dot, the menu's Redeploy (a database's Deploy) carries one too and is named "Redeploy (changes waiting)" for screen readers, and the banner under the strip keeps its own Redeploy.
- **A deployment's page** shows Open service (Open preview for a preview's deployment) and ⋯ with Cancel deployment, Redeploy and Redeploy this version.
- **A preview's page** shows Visit (greyed while the preview isn't live) and ⋯ with Open on phone (phone), View pull request (pull request), Redeploy (rocket) and Remove preview (trash, red).

## 42.2 The Previews tab

- **Previews on:** one line of facts in a card: "On for `main`" with a green dot; the slots as small bars and "2 of 3 slots in use"; "Forks built" or "Forks not built"; what isn't shared ("2 variables not shared", a link to Variables) or "Every variable shared"; and Settings at the right for people who can deploy the app.
- **Open pull requests** is one list card with its count and the search (number, title, branch or author). Each pull request is a row:
  - the site's screenshot (spec 43), or a quiet window outline while there is none;
  - the title with its number, and under it the address once Ready, or a line saying what is happening (deploying which commit, why it failed in red, why it waits or isn't built);
  - the status as a coloured dot and word, with how long the deploy took, how long it has been deploying, or its place in line;
  - the branch and the commit, each with its icon;
  - how long ago, and by whom;
  - ⋯ with Visit, View pull request, Redeploy and Remove preview, as far as each applies.
  The whole row opens the preview's page. Under 1024px the status, source and time share one line under the title.
- **Recently closed** is a list card of the same rows, without screenshots or a menu.
- **Previews off, or not available:** the empty state shows how previews work in three steps (open a pull request to the base branch; it deploys on its own at its own address, linked in a comment; close or merge it and its preview is removed), then Turn on previews, or the reason they can't be used.

## 42.3 A preview's page

One summary card, like a deployment's page in other dashboards: the screenshot at the left (it opens the site while live; without one it says when one comes), and at the right the pull request (a link, with its number), the address with Copy, Status, Opened (how long ago, by whom), Source (branch into base, the commit, and whether it came from a fork), Data and Removed. Under 1024px the screenshot sits above the facts. The Last deploy card shows Status with its dot, Started, Took and the commit, with Open log.

## 42.4 An app's Overview

The summary card becomes the same screenshot card: the screenshot (it opens the site when the app has an address), then Domain (as before, with Copy and Visit), Status, **Last deploy** (its title, a link to the deployment, with the commit and how long ago, and "Failed" in red when it failed) and Source (the kind and repository or image, and the branch, with icons; the ⓘ keeps the container and port). Source, Build and Deployments stay folds under it. Below 1024px the screenshot sits above the facts and fills the card's width (owner's request, 2026-12-22). Databases and Compose services keep their Overview.

## 42.5 The Services page

(The cards' address, commit and running deploy changed on 2026-12-24: [48](48-model-providers-and-console-polish.md) 48.4 wins over the list below. Since 1.4.9 Visit is an icon button, the person's own domain is the one shown and more domains are a "+2" beside it: [51](51-visits-one-width-and-own-roles.md) 51.4.)

The services are **cards in a grid** (about 300px each, one column on phones) instead of rows, like a hosting dashboard's projects:

- On top, an application's screenshot (2:1, the top of the page); other kinds show their type with its icon (phones leave this out for them).
- The type tile and the name, with the status beside the name as a dot and word, and ⋯ (Open service; Visit when it has an address; Delete service in red); the address under them, the card's full width (else the type line).
- Where the code or image comes from, as a small outlined chip with its icon (the repository, Git URL or image), and the branch beside it (the last deploy's, else the one it builds from).
- The last deploy's message on its own line, and under it its commit and when, with a dot between ("Failed" first when it failed; "Deploying now" with a spinner and "Last deployed …" while one runs; "Not deployed yet" before the first).

Select still works as in 32.x: a tap anywhere on a card picks it, its tile becomes a round tick, and a picked card takes a blue edge. The Overview's "All services" card keeps its rows.

## 42.6 Small items

- **Source code** (AGPL 3.0 section 13, spec 41): Settings → About has a License fact, "AGPL 3.0", which links to the release's tag in the public repository. The account menu has no such link, and the words "Source code" appear nowhere in the console (owner's request, 2026-12-24).
- Danger menu items draw their icon in red too.

## Acceptance

The console's unit tests check the title rows (test/title-row.test.ts): only Visit and Create URL outside ⋯, every other action with its attributes and icon inside, no buttons only for phones, the dot while changes wait. The browser checks for projects, Compose, rollbacks and the terminal open the ⋯ menus to reach their actions. A look at 375, 768, 1024 and 1440px in Light, Dark and Dusk, with `?sample` on a development server for the Previews tab, the preview pages, the Overview and the Services page, finds nothing cut off or overflowing.
