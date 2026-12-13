/**
 * Preview deployments for the Projects page's "Recent previews" card. Nearzero has no preview
 * deployments yet, so the real answer is always none and the card stays hidden. In development
 * only, `?sample` in the page's address fills it with made-up rows to check the populated look;
 * production builds never do.
 */

export type PreviewStatus = "active" | "building" | "queued" | "failed";

export interface RecentPreview {
  id: string;
  projectName: string;
  serviceName: string;
  /** The pull request it was built for. */
  number: number;
  shortCommit: string;
  status: PreviewStatus;
  createdAt: Date;
}

export function recentPreviews(url: URL, now: Date = new Date()): RecentPreview[] {
  if (import.meta.env.DEV && url.searchParams.has("sample")) return samplePreviews(now);
  return [];
}

function samplePreviews(now: Date): RecentPreview[] {
  const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
  return [
    {
      id: "sample-1",
      projectName: "Shop",
      serviceName: "web",
      number: 42,
      shortCommit: "e7a3c0e",
      status: "active",
      createdAt: ago(3),
    },
    {
      id: "sample-2",
      projectName: "Shop",
      serviceName: "web",
      number: 41,
      shortCommit: "4c19b2a",
      status: "building",
      createdAt: ago(2),
    },
    {
      id: "sample-3",
      projectName: "Blog",
      serviceName: "site",
      number: 18,
      shortCommit: "a91c4f0",
      status: "active",
      createdAt: ago(12),
    },
    {
      id: "sample-4",
      projectName: "Shop",
      serviceName: "web",
      number: 39,
      shortCommit: "9e02d7f",
      status: "failed",
      createdAt: ago(18),
    },
  ];
}
