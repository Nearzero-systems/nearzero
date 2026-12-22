# 45. Sign in, onboarding and the console's address, redesigned (2026-12-22)

The owner's request after 1.4.7: sign in and onboarding should feel as friendly and finished as the best hosted dashboards, in Nearzero's own look, and the console's own domain should be set up from one clear table, during onboarding as well as in Settings. Who may sign in, what onboarding asks and how the address is checked are as specs 04, 18 and 32 have them; this is how the pages look and the one step added.

## 45.1 The split page

- On screens 1024px and wider, sign in, sign up, the invitation page and every onboarding step are two halves. The left is the page as before (spec 21's frame, its grid lines and its single column). The right is a picture: a field of Nearzero blue squares, lighter and darker than the field, and a picture of the console running off the right and bottom edges, showing a server's page (its summary, Ready) and the Agent answering "Why did api restart last night?" with a change it waits to be told yes to.
- The picture is the same in Light, Dark and Dusk. It is decoration only: hidden from screen readers, never focusable, and made from the console's own pieces, so it never needs a screenshot updated. When the right half is narrower than 600px the picture's menu is left out.
- Below 1024px only the left half shows. Error pages (404, 500, unavailable), "No workspace yet", confirming an email and the style guide keep the single column.

## 45.2 Onboarding's third step: Nearzero's address

- An owner who is an instance administrator, on a console with no hostname of its own yet, gets a third step after "Invite your team". GET /onboarding says so as `addressStep: true`. Everyone else keeps two steps, and invited members keep their one.
- **Progress.** Every owner step shows "Setting up {workspace}" ("Setting up Nearzero" before it has a name) with "Step N of 2" or "Step N of 3", and one bar per step, filled up to the current one.
- **Step 2** says "Send invites and continue" when a third step follows, "Send invites and finish" when it doesn't. Sending, skipping and Continue after the invitation links all go to the third step when there is one.
- **Step 3, "Give Nearzero its address":** Hostname (placeholder nearzero.example.com, "A name you own, pointed at this server with an A record.") and Certificate email (the owner's own address to start with, "Let's Encrypt writes here about certificates."). "Save and request HTTPS" saves them as Settings → Domain does; "I'll do this later" goes to the Agent.
- **Once saved, "Point your domain here":** the record to add (Type, Name and Value, each value with Copy), then three stages, each Done, In progress or Next: "DNS points here" (with the check's own words while it waits), "HTTPS certificate" (requested once DNS points here, usually a minute or two) and "Ready" (the console's https address). Under them: when DNS was last asked and "Checking again every 15 seconds". "Check now" asks DNS at once; "I'll finish this later" goes to the Agent, and a line says Settings → Domain shows where it stands and changes the hostname. When the address is ready the page says "Nearzero has its address", shows it with Copy and Visit, and offers "Continue to the Agent".
- Only someone who may set the console's address can open the step; anyone else who opens it goes on to the Agent.

## 45.3 Settings → Domain

- **One table, "Nearzero's addresses"**, with a line on what it is for (a hostname pointed at this server gets a free Let's Encrypt certificate that renews on its own). Columns: For, Domain, Status and actions.
  - **Dashboard (this console):** the hostname with Copy (and Visit once it has HTTPS), or "Not connected"; its status; "Check again" while it isn't ready, and "Change", which opens the hostname form under the table with the cursor in it (Cancel closes it).
  - Under the Dashboard row, while a hostname is saved: the check's words, the record to add (Type, Name, Value, each value with Copy), any warnings, the certificate, and when DNS was last asked.
  - **Automatic hostnames (for apps):** the platform domain set at install, with Copy, or "None" and "Off". It can't be changed here.
- With no hostname yet the form is open from the start, headed "Connect a domain".
- **Status words**, for the API's checklist too (spec 18, About Nearzero): Ready, Waiting for DNS, Getting a certificate, Needs setup.
- While DNS or the certificate is on its way, the page (like 45.2's step) asks again every 15 seconds with a pulsing dot and "Checking every 15 seconds", only while the tab is in view, and redraws once the state moves.
- On phones each address is a block: its name with the status beside it, then the domain, then its buttons, then the record, its three values stacked.

## 45.4 Not done, and why

- **Google and GitHub sign in.** Each self-hosted install would need its own OAuth app registered by whoever installs it; Nearzero stays with email and password (and two factor sign in) until that can be set up in Settings.
- **A one-command server join.** Adding a server is by SSH key from the Add server dialog (spec 13); there is no installer that only joins a server yet.
- **Disconnecting the console's domain.** There is no API to undo the console's hostname; changing it follows the migration steps in the install guide, which the Change form says.
