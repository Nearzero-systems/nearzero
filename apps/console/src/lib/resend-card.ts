import type { EmailSettings } from "./data/index.ts";

/**
 * API keys' Resend card (spec 32.7): the workspace's own email setting, the same one as Members
 * & access' invitation emails and the one email channels send with unless they have their own
 * (spec 32.23a), shown like the Agent model and Firecrawl cards. Only "Added" and
 * the key's last 4 characters are ever shown. Saving and Remove use Members' routes
 * (PUT and DELETE /workspace/email), so the same rules and the same rule for who may change it
 * apply in both places.
 */

export const RESEND_CARD = {
  title: "Resend",
  need: "Optional",
  text: "Sends this workspace's invitation and notification email. Get a key at",
  link: { href: "https://resend.com/api-keys", label: "resend.com" },
  placeholder: "re_…",
  senderPlaceholder: "Your Team <team@yourdomain.com>",
  warning:
    "Removing it turns this workspace's own email off. New invitations fall back to this server's email settings, or to a link you send yourself. Email channels that send with this workspace's email stop until it has email settings again.",
} as const;

export type ResendCardStatus = "not_added" | "added" | "unreadable";

export interface ResendCardView {
  status: ResendCardStatus;
  /** "…9876": the only part of the key ever shown. */
  lastFour: string | null;
  addedAt: string | null;
  addedBy: string | null;
  /** The From address to fill in. */
  sender: string;
  /** Saving needs a key: none is saved that can be read and kept. */
  keyRequired: boolean;
  /** How the workspace's email goes out until a key is added, or what adding one changes. */
  note: string | null;
  canManage: boolean;
}

export function resendCardView(settings: EmailSettings): ResendCardView {
  const saved = settings.workspace;
  const resend = saved?.provider === "resend" ? saved : null;
  const key = resend?.resendKey ?? null;
  const status: ResendCardStatus =
    !resend || !key ? "not_added" : resend.secretReadable ? "added" : "unreadable";
  const note = (() => {
    if (saved?.provider === "smtp" && saved.smtp) {
      return `This workspace sends its email through SMTP (${saved.smtp.host}:${saved.smtp.port}), set in Members & access. Adding a Resend key here switches it to Resend.`;
    }
    if (status !== "not_added") return null;
    // Notification email uses only the workspace's own settings (spec 32.23a): this server's
    // are for invitations.
    return settings.source === "instance"
      ? "Without a key, invitations go out with this server's email settings, and email channels that send with this workspace's email send nothing."
      : "Without a key, invitations give you a link to send yourself, and email channels that send with this workspace's email send nothing.";
  })();
  return {
    status,
    lastFour: status === "not_added" ? null : (key?.lastFour ?? null),
    addedAt: status === "not_added" ? null : (key?.addedAt ?? null),
    addedBy: status === "not_added" ? null : (key?.addedBy?.name ?? null),
    sender: saved?.sender ?? "",
    keyRequired: status !== "added",
    note,
    canManage: settings.canManage,
  };
}
