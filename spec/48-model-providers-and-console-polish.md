# 48. Model providers, the status page in Settings, and console polish (2026-12-24)

The owner's requests after the status page: the Agent should not depend on OpenRouter alone, one model provider is active at a time with its models fetched from the provider, the status page belongs in Settings, and a round of fixes to the Services page, hover states, folds and the sign-in picture. Where 4.8, 19.10, 25, 42.5, 45.1 or 47.3 disagree with this section, it wins.

## 48.1 One model provider at a time

- A workspace runs the Agent on one of six providers, with its own key: **OpenRouter**, **OpenAI**, **Anthropic**, **Google** (Gemini), **xAI** (Grok) and **Mistral**. Nearzero ships no key and never reads one from the server's environment.
- Only one provider's key is kept. Saving a key for another provider replaces the saved one in the same step, and the Agent runs on the new provider from its next turn. There is no fallback from one provider to another.
- Saving a key checks it with the provider and fetches the models the provider offers for that key, keeping those that can take tools (the Agent needs them). A key the provider refuses is not saved. A key for a direct provider that offers no such model is not saved. OpenRouter keys are saved even when OpenRouter can't be reached; direct providers must answer.
- A key whose account is out of credit or past its spending limit is saved, with the state "Out of credit".
- A key that looks like another provider's (for example `sk-ant-` while OpenAI is chosen) is refused with "This looks like an Anthropic key. Choose Anthropic above."
- **The model:** Automatic, or one model from the fetched list. Automatic is Claude Sonnet 5.6 on OpenRouter (or the instance's default model when the operator set one), and on a direct provider the first of Nearzero's recommended models for that provider that the key offers, else the first model listed. A chosen model that the provider no longer lists falls back to Automatic, and Settings says so.
- **When the key stops working mid-use:** a refused key or an empty account makes the turn wait for an owner or admin as before (19.10), naming the provider. When no listed model can be used, the Agent says "<Provider> doesn't offer a model the Agent can use with this workspace's key. An owner or admin can check the key, or choose another provider, in Settings → API keys."
- **Each provider's own API:** OpenRouter, Google, xAI and Mistral through their OpenAI-compatible chat API; Anthropic through its Messages API; OpenAI through its Responses API, since its newest models refuse tools together with reasoning on the older one. Nothing is stored at OpenAI: what a model reasoned comes back encrypted and goes along with the results of the actions it asked for, within the same turn.
- **Reasoning has its own room:** providers count what a model thinks against the answer's length, so a turn asks for 4,096 tokens more than the answer may have, and a model that thinks first isn't cut off before it answers.
- Titles and follow-up suggestions use the same provider: OpenRouter's small default model, or the provider's recommended small model.
- Audit: `keys.model-saved` (provider, and the provider it replaced), `keys.model-removed`, `agent.model-chosen` (provider and model, or "automatic"). Keys never appear in the audit log.

## 48.2 Settings → API keys: the Agent model card

One card, **Agent model**, replaces the OpenRouter card. Owners and admins only, as before.
- Pills: "Required", and the key's state: Not set up, Ready, Key refused, Out of credit, Add it again (the install's secret changed), No model.
- **The saved key** (when there is one): the provider, the masked key, "Added <date> by <person>", "Last used <when>", **Check** (checks the key again and fetches the list again; a new key being typed below stays) and **Remove** (asks first; the Agent stops answering until a key is added).
- **Adding or changing:** a provider dropdown, the key field (its placeholder is that provider's key shape, such as `sk-ant-…`), and **Add key**, **Replace** (same provider) or **Switch** (another provider). Under them, where to get a key for the chosen provider, with a link. Choosing another provider while a key is saved shows "Saving replaces your <provider> key. The Agent then runs on <new provider>, and its models are fetched from there."
- **The model:** a dropdown with "Automatic (<model>)" and the fetched models by name (the id is added when two names are the same), and **Save**. Under it: "<N> models from <provider> that can take actions, fetched <date>. Check fetches the list again." (or "<provider>'s model list couldn't be fetched yet. Check fetches it again.", with the model chosen still in the menu, so Save keeps it) and "The Agent uses <model>, chosen <date> by <person>." or "The Agent uses <model>, picked automatically." When the chosen model is gone: "<provider> no longer offers the model you chose, so the Agent uses Automatic's. Choose another model."
- Toasts: "Saved. <Provider> took the key and offers <N> models the Agent can use.", "Saved. The Agent now runs on <Provider>; the <old provider> key was removed.", "Saved. OpenRouter couldn't be reached to check it; it's checked the first time the Agent uses it.", "The Agent now uses <model>.", "The Agent now picks its model: <model>.", "Key removed".
- The Firecrawl and Resend cards are unchanged.

## 48.3 The status page moves to Settings

- The main menu no longer has **Status page**. It is **Settings → Status page**, between Backups and Notifications, for owners and admins (and anyone with the status page permission). The old address `/dashboard/status-page` redirects to `/dashboard/settings/status-page`, and notification links point to the new one.
- The page opens with an **overview** card: on the left a small preview of the public page (an address bar, the title, which follows the Title field as it is typed, the overall state with its coloured dot, and up to five services with their uptime or state, then "N more services"); on the right four facts: Visibility (Published or Not published, with "Its address shows nothing until you publish it."), Address (a link with Copy), Your own domain, and Services ("N services, each checked every minute"). **Open** sits in the title row once it is published.
- The groups under it (the page, your own domain, services) keep 47.3's content, stacked.

## 48.4 The Services page cards

Changes to 42.5:
- The address is no longer printed under the name. A service with an address gets a **Visit** button (outlined, opening a new tab) at the right of the source line.
- The commit hash is gone from the card. The last deploy's message is one line, cut with "…", the whole message showing on hover; under it "Failed" in red when it failed, and when it finished.
- While a deploy runs, the card says so once: the status beside the name already says Deploying, so the deploy line shows a 12px spinner, centred on the line, and the running deploy's own message, and under it "Building, started <how long ago>" or "Waiting to start, queued <how long ago>". The row view says the same.
- The control plane's service summary gives a running deploy its title, branch and start time (`inProgress: { id, status, title, branch, since }`).

## 48.5 Hover fills instead of underlines

- Links that open a row (deployments, service variables, the Projects page's production list) never underline on hover: the whole row takes the hover fill (`--nz-hover`) over 120ms.
- Links standing alone in text (the service hero's address and links, the gate note, the firewall's links, a request's service, a preview's address and app name, onboarding's "Start again") take a soft rounded fill on hover instead of an underline, without moving the text.
- Text links that are always underlined (`nz-text-link`) stay as they are.

## 48.6 Folds

- A fold's header is 40px tall, takes the hover fill, and keeps the box's rounded corners at the top and, while closed, at the bottom. The arrow is grey and turns dark on hover or when open, turning over 240ms with a soft ease.
- Opening a fold slides it open over 260ms and fades its content in with a 4px settle; closing reverses it. With reduced motion nothing moves.
- Firewall → Rules, **How publishing works**: its steps are numbered in the same small circles as the rules above it.

## 48.7 The sign-in picture

The console in the right half (45.1) is drawn 1.2 times larger than a plain fit, never above its own size: its chat column gives up the room, so nothing is cut at the edge and its text reads at close to the console's own size. Below 1024px, where it isn't drawn, it doesn't play.

## Acceptance

- Control tests (`test/agent/model-providers.test.ts`): the provider list and the models that take tools, the key checks for each answer, saving and switching keeps one key, Check, the chosen model and its fallback, Anthropic and OpenAI turns, a refused key waiting, no model, no key.
- Browser checks: `people.e2e.ts` adds, switches and removes a model key in Settings → API keys; `status-page.e2e.ts` opens the status page from Settings, follows the old address's redirect, and finds no main menu link.
- A look at 375 and 1440px in Light, Dark and Dusk finds nothing cut off on the API keys page, the status page, the Services page and the sign-in page.
