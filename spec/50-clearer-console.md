# 50. A clearer console (2026-12-24)

The owner's requests after company sign-in: every page should make sense to someone who opens it for the first time. What comes first is what most people need, a page says a thing once, and an empty page says what it is for and gives the one next step.

## 50.1 Sign-in order

- The email and password come first. Under them, after a hairline with "or", is single sign-on when it is set up ([49](49-company-sign-in-audit-and-guided-setup.md) 49.4).
- There is no help text for a forgotten password on the sign-in page.

## 50.2 The eye in password and key fields

- Every field for a password or a key has an eye inside it, at the right. It is there only while the field holds something, so an empty field has none.
- It shows what was typed and hides it again, keeping the text cursor where it was. Its name is "Show password" or "Hide password", and "Show what you typed" or "Hide what you typed" for a key.
- The field is hidden again when its form is sent, its dialog closes or it is emptied.

## 50.3 Text boxes keep their size

- No text box has a resize handle. It keeps its size and scrolls. The Agent's box still grows with what is typed.
- So each box is as tall as what goes in it needs: a Compose file shows sixteen lines, a mounted file's content five.

## 50.4 Sections that start closed

- On an app's Overview, **Deployments** starts closed. On its Settings, **Domains** starts closed too, like every other section there.
- A refresh keeps what the person opened (48.6). A link to a section opens it.

## 50.5 The notifications bell

- Up to 5 deployments, one line each: an icon for how it went, a short sentence and how long ago ("2h"). "checkout-api failed to deploy", "was deployed", "is deploying", "is waiting to deploy", "deploy was cancelled". The project is named only when two listed services share a name.
- The commit message, commit and branch are on the deployment's page, one click away. **View all deployments** ends the list.
- The link at the top is a button to **Settings → Notifications**. The badge, the blue dots, invitations and stopped channels work as in 11.5 and 32.28f.

## 50.6 The account menu

- The theme picker is one bordered control of three parts split by hairlines. A part takes a soft fill on hover, and the chosen one the brand's fill.
- "Source code" left the menu, and then the console (owner's request, 2026-12-24). In **Settings → About** the license itself, "AGPL 3.0", links to the release, which AGPL 3.0 section 13 asks for ([41](41-agpl-license.md)).

## 50.7 Previews

- Before there are previews, the tab says what is true now with one button (**Turn on previews**, or **Choose a repository** when the app has none that previews can come from), then how previews work in three steps: open a pull request, get a link to try it, merge or close it.
- Under the steps: a preview gets the app's variables except the ones marked as not shared, and starts with empty volumes.

## 50.8 One card for every tab, and Variables

- Variables and Backups are cards with the same head: the name, a count when there is something to count, an ⓘ that says what it is, and the buttons at the right. An empty card says what is missing and has the button that adds the first one.
- **Variables**: the service's own first, then the environment's shared ones, which are read here and edited on the Shared variables page (**Edit shared**, or **Add shared variables** when there are none). Names and values are a table. One **Show values** covers both cards.
- With none: **Add variable** and **Paste a .env file**.

## 50.9 Advanced: Ports and Mounts

- With no ports or mounts, each section says so in a few words and has one button to add the first. When one is needed is behind the ⓘ beside its name.
- The column names show once there is a row, and **Save** once something changed.

## 50.10 Logs

- On a service's page the log fills the window and scrolls inside itself, so the page never does. The toolbar stays above it.
- A running service that has written nothing says "No output yet. New lines show here as the service writes them."

## 50.11 Backups

- With no schedules, the card says the one next thing, in the order it has to be done: choose where backups go, add a volume, or add the first backup.
- **Restore** and **Add backup** are in the head once they can be used. No button is shown that can't be pressed.

## 50.12 Firewall → Overview

- The page is a list of what the firewall can do. Each row has a name, whether it is on, how many requests it stopped, and one button (**Edit**, **Set up**, **Add addresses**, or **View** for people who may not change it).
- Each row is one line: the name, whether it is on, what it covers, what it stopped and the button, in the same columns on every row.
- Requests to the server's IP address are always turned away and say so. An empty block list reads as off, since it stops nobody.
- A row's button opens the rule it names, marked for a moment.
- What a protection does is behind the ⓘ beside its name, in words that need no knowledge of routers. On Rules, each rule shows its numbers or list and where it applies, and the full sentence is behind its ⓘ.
- Pages show no spec numbers.

## 50.13 Order, names and duplicates

- **Settings** opens from the account menu only (50.18). It is not an item of the main menu (owner's decision, 2026-12-24).
- The rows of the Settings menu are as wide as the main menu's, 8px from each edge, so their text starts under the menu's title.
- Settings → Channels is now **Settings → Notifications**, with **Add channel**.
- Buttons are in sentence case and name what they add: "Create project", "Add new", "Add server", "Add SSH key".
- Settings → Status page starts with the services, then the page, then the workspace's own domain.
- Settings → Domain shows the A record to add above the fields that need it.
- A page with nothing in it says so once. Servers says what a server is for and leads to the first SSH key, then the first server.
- On Profile, the heading, **Enable 2FA**, the fields and the avatars share the same left and right edges.
- When the request log can't be read, Analytics says so and why.

## 50.14 The service card

- Everything on a card sits on one grid: a 32px column for the tile and the icons, then the text, so the name, the source, the branch and the last deploy start at the same edge.
- What a service is ("Application") sits right under its name, on one line. The container name Nearzero gives a database or a stack shows on hover.
- A database's tile, and its picture while there is no screenshot, is the database's own logo in its own colors. A Compose stack has Docker's.
- The branch is on the source's line, at the right. A long source is cut with "…" and is whole on hover (owner's decision, 2026-12-24).
- A failed deploy says **Deploy failed** at the right of the deploy's line, apart from the service's own state above it. Its time is under the message.
- While picking services on a phone, the bar at the bottom has the count on one line and its buttons under it, so **Delete** always fits.

## 50.15 Small rules for every page

- The ⓘ keeps the normal cursor.
- Text is one solid color. No text has a gradient.
- A form that arrives cut off reads as an empty form, and a visitor who leaves while a page is on its way isn't an error in the log.
- An action is never hidden on a phone. A table may drop columns there, but not the one with its buttons: an invitation's actions are in a ⋯ menu, like a member's.

## 50.16 Explanations on hover (owner's decision, 2026-12-24)

The owner found the pages too full of text. A page shows names, states and buttons. What something means, or how it works, is behind an ⓘ beside its name (21.14), or opens on the state itself.

- **Pages, cards, dialogs and sections** have no paragraph under the title. What they are for is behind the ⓘ beside it.
- **Fields and switches** have no hint under them. The hint is behind the ⓘ beside the label, and screen readers hear it as the field's description.
- **States and roles** open their own details: hovering, focusing or tapping "Not published" or "Member" says what it means.
- **What stays on the page:** errors and warnings; what deleting, turning off or changing something will do, in the dialog that does it; what a person has to do or copy in this step, such as DNS records, the steps at an identity provider and secrets shown once; one short sentence when a page is empty; and why an action can't be taken yet.
- The first field of a dialog gets the focus, not the ⓘ beside its title.

## 50.17 Titles in the landing's font (owner's request, 2026-12-24)

The owner asked for the serif titles of Dusk to be in the font of nearzero.dev, everywhere in the console.

- Every title is in **Bricolage Grotesque 600** in Light, Dark and Dusk: list, settings, service and project pages, the settings menu's heading, sign-in, setup and error pages, the Agent's greeting, and the public status page.
- Sizes stay as they were, except Dusk's page titles (26px to 22px) and its sign-in titles (34px to 28px, as in Light and Dark), because this font is wider than the serif. The title strips keep their height.
- The brand word stays in Space Grotesk. Names on cards, menus, labels and text keep the interface font.
- Instrument Serif isn't shipped any more.

## 50.18 The account at the top, help at the bottom (owner's request, 2026-12-24)

- **The account button** is at the header's right end, beside the bell, on every page and at every width. It is the person's avatar alone, and its tip says who is signed in. It is no longer at the bottom of the sidebar, the rail or the phone menu.
- **Its menu** opens under it: the avatar, name and email, which lead to Profile; the theme picker; Settings; Support; and Log out. It grows from the avatar over 200ms, its parts following one after the other, and closes in 100ms like every menu. Under reduced motion it is there at once.
- **The bottom of the menu** (sidebar, rail and phone menu alike), under a hairline: **Feedback**, **Documentation**, then one bordered bar as wide as the rows, in equal parts like the theme picker, with a centred icon for each place Nearzero is on: Discord (support), X and GitHub. A part takes a soft fill on hover, and its tip names it. An icon shows only when its address is known (`lib/routes.ts`). In the rail the names are hidden and the bar stands upright. Their icons play on hover like the others (32.4).
- **Feedback** opens a dialog with one box. **Send by email** opens the person's email app, and **Post on GitHub** opens a new issue, with their words and their Nearzero version filled in. They read it and send it from there: the console sends nothing itself (23.9). An empty message is refused. The words stay in the box, so nothing is lost when no email app opens.
- A dialog opened from the phone menu closes the menu first, and focus then returns to the header's menu button.
- Nearzero checks nothing daily and reports nothing home (owner's decision, 2026-12-24).

## 50.19 The menu folds on every page (owner's request, 2026-12-24)

The owner looked for the button that folds the menu on Projects and found none: it was on the Agent's and a project's pages only, as a faint arrow on the line.

- **Every page with the menu** can fold it to the icon rail and open it again. The new-application page still shows the rail alone (32.37), and phones have the menu sheet.
- **The whole right edge is the button**, 13px wide over the line. Under the pointer the line turns blue.
- **A handle** halfway down shows it: 22px, with a 1px edge and 9px corners (51.5), a fill and an arrow pointing the way the menu will go. It is the one icon button with an edge (21.13), because it sits on a line. Its tip says "Collapse sidebar" or "Expand sidebar".
- **The choice holds on every page**, across visits, from the first paint. Until there is one, a project's pages start folded, because they have a menu of their own, and every other page starts open.
- In the rail each icon's tip names its page, and the folding moves as in 21.7.

## 50.20 Every button answers

The page check (`bun run sweep`) presses every button on every page, as the owner and as a member, and every item of the menus they open. It fails on a button something covers, one that does nothing at all, a script error, a failed request, an error message for a plain press, and a dialog or menu that leaves the window or stays open after Escape. `SWEEP_ONLY=clicks` runs that part alone. Buttons that send a form are left to the browser suites, which fill the forms in.

## 50.21 Errors in words a person can use

- A runner of another version can answer in a shape this Nearzero doesn't know, in the minutes between an upgrade and its own update (32.25). Every page that reads its answer says: "The server's runner answered in a way Nearzero doesn't know. It updates itself after an upgrade: try again in a few minutes." The checker's own words are never shown.
- A deploy that fails by a mistake in Nearzero itself says "Something went wrong in Nearzero itself. Deploy again; if it happens again, send us this log with Feedback." The error's own words stay in the deployment's log.
- **Create URL** on a Compose app whose file doesn't say which service answers the web opens **Add domain** with the app chosen and its services to pick from (10.6).

## 50.22 Tables whose rows end in buttons

- Where such a table is narrower than 860px, each row is a card: its name and pill first, then each fact beside its name, then the buttons. No button is ever out of view.
- These are a service's Backups, Settings → Backups, and the DNS zones, certificates and environment defaults in Domains. The width is the table's own, so an open menu beside it counts.
- Rows and cells name their roles, so a screen reader still reads a table.

## Acceptance

- Sign-in lists the password form first and every other way under it. An empty password field shows no eye; a filled one does, and it turns the text on and off.
- Deployments and Domains are closed on a first visit, and a person can open them with a click or the keyboard.
- On a phone, a tablet and a desktop, in Light, Dark and Dusk, no service tab is wider than the page, and Logs never makes the page scroll.
- A member who may not change something is never shown a button to change it.
- The account menu opens inside the window at every width, and the phone's crumbs stay whole beside it. Feedback leaves the console only through the person's own email app or GitHub.
