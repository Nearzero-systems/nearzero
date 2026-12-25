# 51. Visits everywhere, one width, and a workspace's own roles (2026-12-24)

The owner's requests after 1.4.8, from screenshots of the console in use: less on each screen, everything the same width, requests grouped by who made them, fewer lines, and roles a workspace makes for itself.

## 51.1 Requests are listed as visits, on Analytics too

- Analytics' **Requests** view and a project's **Logs** are the same list ([37](37-firewall-and-request-logs.md) 37.4): one row per visit, which is one address and one browser with no more than 30 minutes between requests. The row shows the newest request and how many there are. Opened, it gives way to a header that says who and when, over the visit's requests.
- The columns are Time, Status, Service, Request, Country and Duration, in both places. What the ⓘ on each row used to say (client, protocol, server) is in the request's drawer.
- **Times in lists have no seconds**: "22:04", with the day in front when it isn't today. The exact time is on hover and in the drawer.
- The time of the last refresh is on the Refresh button's tip, not on the page.
- A request for a bare IP address, with no hostname, is a scanner's and is left out of both lists and their counts.

## 51.2 Analytics for one project

The filters gain **Project**. The numbers, the chart, the cards and the visits then count the requests that reached any of its services.

## 51.3 Logs on a phone

Under 640px each visit is two lines: the status, method, path and time, then the service, country and duration with the count at the right. The hostname is left to the request's drawer. On Analytics the Time heading stays above the times, to turn the order around. Nothing is cut in the middle of a word or drawn over anything else, the toolbar's buttons share one line, and the page never scrolls sideways.

## 51.4 A service's address

- **The person's own domain is the one shown.** The hostname Nearzero makes is shown only while there is no other, and never beside one. It is called "Automatic hostname" where a list has to name it.
- More domains are a small "+2" right beside the first. A click opens the others under it, and another click puts them away.
- **Visit is an icon button** with a tip, on service cards, service pages and Compose pages.

## 51.5 Fewer lines

- At most one level of boxes on a page: a card inside a card, a table inside a card and a section inside a card have no edge of their own.
- A list inside a card has hairlines between its rows and no box of its own.
- Two lines never touch or run side by side: a card's header and the list under it share one.
- Labels over a value are in the interface font as they are written. No label is in spaced capitals.
- The handle that folds the menu (50.19) has rounder corners, 9px.

## 51.6 A picked project or server is an attachment

- Picking a project or a server from the Agent's "+" adds it above the message as a chip with its icon, name and ×, beside the files. Nothing is written into the message.
- Up to 10 can be picked, each once. The Agent is told exactly which ones are meant, by their ids, and only those the person can still see count.
- The sent message shows the same chips, and Edit and Retry bring them back.

## 51.7 Session names stay on one line

A long session name is cut with "…". While the pointer is on it, or it has keyboard focus, it glides to its end and back. Under reduced motion it stays still, and the tip has the whole name.

## 51.8 Settings pages share one width

- Every settings page, and Profile, fills the same column. Fields that belong together share a row, so no card is narrower than another.
- **Profile** is in the Settings menu, right below About Nearzero, for everyone. The avatar's menu still leads to it.
- A page with nothing in it yet, such as Backups with no destination, has its message in the middle of the page.

## 51.9 A workspace's own roles

Owners and admins can make roles beside Owner, Admin and Member, up to 50, in **Settings → Members & access → Roles**.

**What a role is.** Someone with one is a member. The role says what they may do; which projects, servers and Git accounts they do it with still comes from access policies and direct access ([04](04-identity-and-access.md) 4.7). A role never reaches further than that, and none can hold what only owners and admins may do: people, roles, policies, sign-in, the audit log, Agent policies, API keys.

**With what they're given** (all on for a new role, and all of them what a plain member can do):

| Permission | Allows |
| --- | --- |
| Deploy and run services | Deploy, start, stop, reload, cancel and roll back, and open a terminal |
| See and change variables | A service's and an environment's variables, and a database's password |
| Change domains of services | Add, change and remove a service's hostnames |
| Back up services | Set up a service's backups and run them |
| Restore backups | Replace a service's data with a backup, and look inside backups |
| Manage tasks | Add, change, run and remove scheduled commands |
| Use the Agent | The Agent and its sessions. The Agent acts with the person's own rights, so it can never do more than they can |

**Also allow** is the capabilities of 4.7. With none of either the role is **read only**: they see what they're given and change nothing.

**What someone without a permission sees.** The page without it: no Variables or Backups tab, no Deploy, no eye on a password, no Domains link, no Agent in the menu (they start on Projects). An address opened by hand, and the API, answer 403 "You can't edit this service's variables: your role, Viewer, doesn't include it. Ask an owner or admin of this workspace." Something they weren't given still answers 404, whatever their role.

**Giving it.** The same choices, Admin, Member and the workspace's own, in Add user, Change role and single sign-on's "New people start as". Each says what it can do behind its ⓘ. A change holds from the person's next request. Becoming an admin clears it. The person's Access dialog marks what comes from their role ("From Release manager"), and the audit log and the access report name it.

**Changing and deleting.** A changed role holds for everyone who has it at once. A role that people or invitations have, or that single sign-on starts with, can't be deleted: "2 people and 1 invitation have this role. Give them another role first." Deleting it from under them would have made them plain members, who can do more. Names are 1 to 40 characters, one of each in a workspace, and not Owner, Admin or Member.

## 51.10 Saving single sign-on goes straight to the test

- **Save and test sign-in** saves, then opens the provider's own sign-in at once. Before, it came back to the page, and the test was another button.
- The issuer is taken the way people paste it: without https://, with `/.well-known/openid-configuration` at the end, Okta's admin address, or a Microsoft tenant ID alone. The page shows the address that was found.
- What the provider says when it refuses is on the page after the test, with the next thing to do. A test that was started and never came back says so.

## Acceptance

- Analytics and Logs show the same visits for the same project, at 375, 768, 1024 and 1440px, in Light, Dark and Dusk.
- Every settings page's first card starts and ends at the same place.
- Each everyday permission, left out of a role, refuses its actions in the API and takes its buttons off the page; no page a read only person can open fails.
- A member can't read, make or give roles.
- Another workspace's role can't be given, read or changed.
