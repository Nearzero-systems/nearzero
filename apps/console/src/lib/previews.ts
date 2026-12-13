import type { ServiceDetail } from "./data/index.ts";
import { durationLabel } from "./deploys.ts";
import { sourceFacts } from "./git-providers.ts";
import type { PillStatus } from "./projects.ts";
import { servicePath } from "./routes.ts";
import { appSource } from "./runtime-rules.ts";
import { shortPastTime } from "./time.ts";

/**
 * Pull request previews: an application that builds from a Git repository gets a preview per
 * open pull request, at its own address with its own empty database, removed when the pull
 * request closes. The control plane has no previews yet, so the real state is "not available"
 * with nothing open: the Previews tab explains them and the preview pages answer not found.
 *
 * To look at the populated pages while building them, `?sample` on a development server (never in
 * a production build) shows the sample below: example.com / acme.dev addresses only.
 */

export type PreviewStatus = "active" | "building" | "error" | "waiting";

export const PREVIEW_STATUS: Record<PreviewStatus, { label: string; pill: PillStatus }> = {
  active: { label: "Active", pill: "ok" },
  building: { label: "Building", pill: "run" },
  error: { label: "Error", pill: "fail" },
  waiting: { label: "Waiting", pill: "idle" },
};

/** A preview deploy's four steps, in order. */
export const PREVIEW_STEPS = [
  "Queued",
  "Build",
  "Start and health check",
  "Address and certificate",
] as const;

export type StepState = "done" | "running" | "failed" | "waiting";

export interface PreviewStep {
  name: (typeof PREVIEW_STEPS)[number];
  state: StepState;
  /** How long a finished step took. */
  tookMs: number | null;
}

export interface PreviewLogLine {
  /** Time since the deploy started, "00:21". */
  at: string;
  text: string;
  failure?: boolean;
}

export interface Preview {
  number: number;
  title: string;
  status: PreviewStatus;
  /** The preview's own hostname. */
  hostname: string;
  branch: string;
  /** The branch the pull request goes into. */
  base: string;
  author: string;
  commit: string;
  createdAt: Date;
  /** How long its last deploy took; null while one runs or waits. */
  tookMs: number | null;
  memoryMb: number | null;
  /** A picture of the preview's page, taken once it is Active. */
  screenshot: { src: string; path: string } | null;
  steps: PreviewStep[];
  log: PreviewLogLine[];
  /** While building: time so far, the usual time, and the last log line. */
  progress?: { elapsedMs: number; usuallyMs: number; line: string };
  /** After an error: when the build stopped, the failing line, and whether an earlier push serves. */
  failure?: { afterMs: number; where: string; message: string; previousLive: boolean };
  /** While waiting for a free slot: its place in line. */
  place?: number;
}

export interface ClosedPullRequest {
  number: number;
  title: string;
  status: "not-built" | "removed";
  /** What happened, in a sentence or two. */
  note: string;
}

export const CLOSED_STATUS: Record<ClosedPullRequest["status"], string> = {
  "not-built": "Not built",
  removed: "Removed",
};

export interface PreviewsView {
  /** Previews can be turned on: false until the control plane has them. */
  available: boolean;
  enabled: boolean;
  /** The branch pull requests target to get a preview. */
  branch: string | null;
  /** How many previews may be open at once. */
  limit: number;
  memoryMb: number;
  /** Pull requests from forks get previews too. */
  forks: boolean;
  /** The app's variables that previews don't get. */
  notShared: number;
  open: Preview[];
  closed: ClosedPullRequest[];
  /** Sample data on a development server (?sample). */
  sample: boolean;
}

/** The branch an application builds from Git, or null when it doesn't build from a repository. */
export function previewBranch(service: Pick<ServiceDetail, "kind" | "settings">): string | null {
  if (service.kind !== "application") return null;
  const facts = sourceFacts(service);
  if (facts) return facts.repository ? (facts.branch ?? "main") : null;
  const source = appSource(service.settings);
  return source.type === "git" && source.url ? (source.branch ?? "main") : null;
}

/** The Previews tab is for applications that build from a Git repository. */
export function hasPreviews(service: Pick<ServiceDetail, "kind" | "settings">): boolean {
  return previewBranch(service) !== null;
}

/** `?sample` on a development server; always false in a production build. */
export function wantsSample(url: URL): boolean {
  return import.meta.env.DEV && url.searchParams.has("sample");
}

/** The previews of an application: today nothing, as previews aren't available yet. */
export function previewsOf(service: ServiceDetail, url: URL): PreviewsView {
  // Spelled out (not wantsSample) so a production build drops the sample entirely.
  if (import.meta.env.DEV && url.searchParams.has("sample")) {
    return sampleView(service, url.searchParams.get("sample") === "off");
  }
  return {
    available: false,
    enabled: false,
    branch: previewBranch(service),
    limit: 3,
    memoryMb: 0,
    forks: false,
    notShared: 0,
    open: [],
    closed: [],
    sample: false,
  };
}

/** One open preview by its pull request number, or null. */
export function previewOf(service: ServiceDetail, number: number, url: URL): Preview | null {
  return previewsOf(service, url).open.find((item) => item.number === number) ?? null;
}

/** The previews taking a slot (everything open but those waiting for one). */
export function usedSlots(view: PreviewsView): number {
  return view.open.filter((item) => item.status !== "waiting").length;
}

/** The preview a full app could let go of for one that waits: one with an error, else the oldest. */
export function removable(view: PreviewsView): Preview | null {
  const holding = view.open.filter((item) => item.status !== "waiting");
  return (
    holding.find((item) => item.status === "error") ??
    holding.toSorted((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0] ??
    null
  );
}

export function previewPath(
  workspace: string,
  service: Pick<ServiceDetail, "id" | "projectId" | "environmentId">,
  number: number,
  sample = false,
): string {
  const tab = servicePath(
    workspace,
    service.projectId,
    service.environmentId,
    service.id,
    "previews",
  );
  return `${tab}/${number}${sample ? "?sample" : ""}`;
}

/** A short clock, "0:42". */
export function clock(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

export function tookLabel(ms: number | null): string {
  return ms === null ? "—" : durationLabel(ms, false);
}

/** "3m ago". */
export function agoLabel(date: Date, now: Date = new Date()): string {
  const short = shortPastTime(date, now);
  return short === "just now" ? short : `${short} ago`;
}

/** "Step 2 of 4". */
export function stepLabel(preview: Preview): string {
  const current = preview.steps.findIndex((step) => step.state !== "done");
  return current === -1
    ? `All ${preview.steps.length} steps done`
    : `Step ${current + 1} of ${preview.steps.length}`;
}

export function memoryLabel(mb: number | null): string {
  if (mb === null) return "—";
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB used` : `${mb} MB used`;
}

// ---------- The development sample (?sample) ----------

function steps(states: StepState[], took: (number | null)[]): PreviewStep[] {
  return PREVIEW_STEPS.map((name, i) => ({
    name,
    state: states[i] ?? "waiting",
    tookMs: took[i] ?? null,
  }));
}

/** A drawn stand-in for a page picture, as an SVG data address. */
function samplePicture(): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360" font-family="system-ui, sans-serif">
<rect width="640" height="360" fill="whitesmoke"/>
<rect width="640" height="40" fill="white"/><path d="M0 40.5h640" stroke="gainsboro"/>
<text x="24" y="26" font-size="16" font-weight="700" fill="black">acme</text>
<text x="472" y="25" font-size="11" fill="dimgray">Shop</text><text x="520" y="25" font-size="11" fill="dimgray">Journal</text><text x="574" y="25" font-size="11" fill="black">Cart (2)</text>
<text x="24" y="84" font-size="22" font-weight="600" fill="black">Checkout</text>
<rect x="24" y="104" width="40" height="40" rx="6" fill="lightgray"/><text x="76" y="121" font-size="12" font-weight="500" fill="black">Linen shirt</text><text x="76" y="137" font-size="11" fill="gray">Sand · M</text><text x="300" y="128" font-size="12" text-anchor="end" fill="black">$68.00</text>
<rect x="24" y="156" width="40" height="40" rx="6" fill="darkgray"/><text x="76" y="173" font-size="12" font-weight="500" fill="black">Canvas tote</text><text x="76" y="189" font-size="11" fill="gray">Olive</text><text x="300" y="180" font-size="12" text-anchor="end" fill="black">$64.00</text>
<path d="M24 212.5h276" stroke="gainsboro"/><text x="24" y="232" font-size="12" font-weight="600" fill="black">Total</text><text x="300" y="232" font-size="12" font-weight="600" text-anchor="end" fill="black">$132.00</text>
<rect x="340.5" y="64.5" width="275" height="140" rx="9" fill="white" stroke="gainsboro"/>
<text x="356" y="90" font-size="12" font-weight="600" fill="black">Pay with</text>
<rect x="356" y="104" width="244" height="34" rx="7" fill="black"/><text x="478" y="125" font-size="12" font-weight="600" text-anchor="middle" fill="white">Apple Pay</text>
<rect x="356.5" y="148.5" width="243" height="33" rx="7" fill="white" stroke="lightgray"/><text x="478" y="169" font-size="12" text-anchor="middle" fill="black">Card</text>
</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function sampleView(service: ServiceDetail, off: boolean): PreviewsView {
  const now = Date.now();
  const ago = (seconds: number) => new Date(now - seconds * 1000);
  const host = (number: number) => `pr-${number}-${service.name}.shop.acme.dev`;
  const base = previewBranch(service) ?? "main";
  const buildLog = (branch: string, commit: string, number: number): PreviewLogLine[] => [
    { at: "00:00", text: `Cloning ${branch} at ${commit}` },
    { at: "00:01", text: "Found a Dockerfile, using it" },
    { at: "00:03", text: "bun install · 412 packages" },
    { at: "00:21", text: "bun run build" },
    { at: "00:44", text: "Compiled 214 modules in 23.1s" },
    { at: "00:58", text: `Image ready: ${service.name}:pr-${number}-${commit}` },
  ];
  const open: Preview[] = [
    {
      number: 42,
      title: "Checkout: Apple Pay button",
      status: "active",
      hostname: host(42),
      branch: "feat/apple-pay",
      base,
      author: "Maya Lopez",
      commit: "e7a3c0e",
      createdAt: ago(180),
      tookMs: 72_000,
      memoryMb: 184,
      screenshot: { src: samplePicture(), path: "/checkout" },
      steps: steps(["done", "done", "done", "done"], [2000, 58_000, 9000, 3000]),
      log: buildLog("feat/apple-pay", "e7a3c0e", 42),
    },
    {
      number: 41,
      title: "Fix cart totals on small screens",
      status: "building",
      hostname: host(41),
      branch: "fix/cart-mobile",
      base,
      author: "Sam Rivera",
      commit: "b41c9d2",
      createdAt: ago(42),
      tookMs: null,
      memoryMb: null,
      screenshot: null,
      steps: steps(["done", "running", "waiting", "waiting"], [3000]),
      log: buildLog("fix/cart-mobile", "b41c9d2", 41).slice(0, 4),
      progress: { elapsedMs: 42_000, usuallyMs: 70_000, line: "Compiling 214 modules…" },
    },
    {
      number: 39,
      title: "New pricing page",
      status: "error",
      hostname: host(39),
      branch: "feat/pricing",
      base,
      author: "Lee Chen",
      commit: "9f2e1a7",
      createdAt: ago(18 * 60),
      tookMs: 38_000,
      memoryMb: 168,
      screenshot: null,
      steps: steps(["done", "failed", "waiting", "waiting"], [2000, 36_000]),
      log: [
        ...buildLog("feat/pricing", "9f2e1a7", 39).slice(0, 4),
        { at: "00:37", text: "src/pricing.tsx:18", failure: true },
        { at: "00:37", text: "Type 'string' is not assignable to 'number'.", failure: true },
        { at: "00:38", text: "The build failed. The previous push is still live." },
      ],
      failure: {
        afterMs: 38_000,
        where: "src/pricing.tsx:18",
        message: "Type 'string' is not assignable to 'number'.",
        previousLive: true,
      },
    },
    {
      number: 43,
      title: "Gift cards",
      status: "waiting",
      hostname: host(43),
      branch: "feat/gift-cards",
      base,
      author: "Maya Lopez",
      commit: "c03d58e",
      createdAt: ago(6 * 60),
      tookMs: null,
      memoryMb: null,
      screenshot: null,
      steps: steps(["running", "waiting", "waiting", "waiting"], []),
      log: [{ at: "00:00", text: "Waiting for a free slot: this app has 3 open previews" }],
      place: 1,
    },
  ];
  const closed: ClosedPullRequest[] = [
    {
      number: 38,
      title: "Dark mode toggle",
      status: "not-built",
      note: "From a fork. Previews of forks are off.",
    },
    {
      number: 36,
      title: "Search suggestions",
      status: "removed",
      note: "Merged 2 days ago. Container, address, certificate and volumes removed.",
    },
    {
      number: 35,
      title: "Footer links",
      status: "removed",
      note: "Closed without merging 5 days ago. Everything removed.",
    },
  ];
  return {
    available: true,
    enabled: !off,
    branch: base,
    limit: 3,
    memoryMb: off ? 0 : 612,
    forks: false,
    notShared: 2,
    open: off ? [] : open,
    closed,
    sample: true,
  };
}
