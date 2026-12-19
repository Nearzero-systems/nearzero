import { z } from "zod";
import {
  PREVIEW_BASE_BRANCHES_MAX,
  PREVIEW_LIMIT_MAX,
  PREVIEW_LIMIT_MIN,
  PREVIEW_NOT_SHARED_MAX,
  type PreviewSettings,
  type PreviewState,
} from "./preview-rules.ts";
import type { ScreenshotView } from "./runner-screenshots.ts";

/** PUT /services/:id/previews: an app's preview settings (spec 33.1). */
export const previewSettingsRequestSchema = z.object({
  enabled: z.boolean(),
  baseBranches: z
    .array(z.string().trim().min(1).max(255))
    .max(PREVIEW_BASE_BRANCHES_MAX)
    .default([]),
  limit: z.number().int().min(PREVIEW_LIMIT_MIN).max(PREVIEW_LIMIT_MAX),
  forks: z.boolean().default(false),
  notShared: z.array(z.string().trim().min(1).max(255)).max(PREVIEW_NOT_SHARED_MAX).default([]),
});
export type PreviewSettingsRequest = z.infer<typeof previewSettingsRequestSchema>;

/** One pull request an app heard of, open or closed. */
export interface PreviewView {
  number: number;
  title: string;
  state: PreviewState;
  /** Why it isn't built or where it waits, in a sentence; null otherwise. */
  note: string | null;
  headBranch: string;
  baseBranch: string;
  commit: string;
  author: string;
  url: string | null;
  fromFork: boolean;
  /** The preview's address while it has one. */
  hostname: string | null;
  /** The preview's service while it exists, for its logs and deployments. */
  serviceId: string | null;
  openedAt: string;
  updatedAt: string;
  closedAt: string | null;
  /** Its place in line while it waits for a free slot (1 is next). */
  place: number | null;
  lastDeployment: {
    id: string;
    status: string;
    createdAt: string;
    startedAt: string | null;
    finishedAt: string | null;
    error: string | null;
  } | null;
  /**
   * The newest screenshot of the preview's own service (spec 43), shown from
   * GET /services/:serviceId/screenshot; null before the first one or without a service. This
   * control plane always sends it; optional only for answers from an older one.
   */
  screenshot?: ScreenshotView | null;
}

/** GET /services/:id/previews. */
export interface PreviewsResponse {
  settings: PreviewSettings;
  /** The app's branch, the default base. */
  appBranch: string | null;
  /** Previews can be turned on for this app; when not, `reason` says why. */
  available: boolean;
  reason: string | null;
  canManage: boolean;
  /** Something the person should know after saving, like a webhook that couldn't be updated. */
  notice: string | null;
  open: PreviewView[];
  /** The last closed ones, newest first. */
  closed: PreviewView[];
}
