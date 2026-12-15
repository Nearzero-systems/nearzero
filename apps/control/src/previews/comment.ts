import {
  PREVIEW_NO_ADDRESS,
  PREVIEW_STATE_LABELS,
  type PreviewState,
  previewLimitNote,
} from "@nearzero/shared";

/**
 * The one comment Nearzero keeps on a pull request (spec 33.1): the preview's state, its address
 * and the commit it shows, edited in place on every change. Markdown every host renders.
 */
export function commentBody(input: {
  state: PreviewState;
  note: string | null;
  host: string | null;
  commit: string;
  appName: string;
  limit: number;
}): string {
  const commit = `\`${input.commit.slice(0, 7)}\``;
  const address = input.host ? `https://${input.host}` : null;
  const lines = [`**Nearzero preview of ${input.appName}**`, ""];
  switch (input.state) {
    case "building":
      lines.push(
        `**${PREVIEW_STATE_LABELS.building}** commit ${commit}.`,
        address ? `It will be at ${address} once the deploy is done.` : "",
      );
      break;
    case "ready":
      lines.push(
        `**${PREVIEW_STATE_LABELS.ready}** at ${address ?? "no address"}, showing commit ${commit}.`,
      );
      break;
    case "failed":
      lines.push(
        `**${PREVIEW_STATE_LABELS.failed}**: the deploy of commit ${commit} didn't finish. Its log is on the app's Previews tab in Nearzero.`,
      );
      break;
    case "waiting": {
      // Waiting for a free slot, or for its previous preview to be removed (its note says so).
      const note = input.note ?? previewLimitNote(input.limit);
      lines.push(
        note,
        note.startsWith("No preview:")
          ? "This pull request gets one as soon as another closes."
          : "",
      );
      break;
    }
    case "not_built":
      lines.push(input.note ?? `**${PREVIEW_STATE_LABELS.not_built}**.`);
      break;
    case "removed":
      lines.push(
        `**${PREVIEW_STATE_LABELS.removed}**: its container, address and volumes were taken off the server.`,
        input.note && !input.note.startsWith("The pull request was closed") ? input.note : "",
      );
      break;
  }
  // Public: Nearzero's own words only, never an error from the server or the DNS provider.
  if (input.note?.startsWith("No address") && input.state !== "removed") {
    lines.push(
      "",
      input.note === PREVIEW_NO_ADDRESS
        ? input.note
        : "No address: Nearzero couldn't give this preview one. The reason is on the app's Previews tab.",
    );
  }
  return lines
    .filter((line, i, all) => !(line === "" && all[i - 1] === ""))
    .join("\n")
    .trim();
}
