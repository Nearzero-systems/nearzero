import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  channelPersonLines,
  personLeftText,
  stopsOnRemovalText,
  takeOverChannelText,
  testLimitText,
} from "@nearzero/shared/browser";
import { standing } from "../src/client/bell.ts";
import { stoppedCard } from "../src/lib/stopped.ts";

/**
 * Spec 32.28f in the console: the channel dialog says whose sight a channel sends with; a
 * channel or shared-volume schedule whose person left says so, with Take over for people who may
 * manage it; the removal dialog names what stops; owners and admins see what stopped in the
 * bell. The control plane decides who sees what; these check the words and where they go.
 */

const SRC = resolve(import.meta.dir, "../src");
const read = (path: string) => readFileSync(resolve(SRC, path), "utf8");

describe("the channel dialog's note (spec 32.28f)", () => {
  test("its person reads one line; anyone else also reads what repointing it does", () => {
    expect(channelPersonLines({ you: true, name: "Olivia Owner", left: false })).toEqual([
      "Sends what you may see.",
    ]);
    expect(channelPersonLines({ you: false, name: "Olivia Owner", left: false })).toEqual([
      "Sends what Olivia Owner may see.",
      "Changing where it sends makes it send only what you may see.",
    ]);
  });

  test("the dialog fills it on edit and hides it when adding", () => {
    const dialog = read("components/notifications/ChannelDialogs.astro");
    expect(dialog).toContain("data-channel-person hidden");
    const client = read("client/channels.ts");
    expect(client).toContain("showPerson(target, channel?.sendsFor ?? null)");
    expect(client).toContain("channelPersonLines(sendsFor)");
    expect(client).toContain("note.hidden = lines.length === 0");
  });

  test("a test over the limit shows its answer in the dialog, as a failure", () => {
    expect(testLimitText(17)).toBe("You've sent a lot of test messages. Try again in 17 minutes.");
    const client = read("client/channels.ts");
    expect(client).toContain('result.dataset.tone = answer.ok ? "ok" : "fail"');
    // The server alert test says so too, as an error.
    expect(read("client/monitoring.ts")).toContain('tone: answer.limited ? "error"');
  });
});

describe("what stopped because its person left (spec 32.28f)", () => {
  test("a channel's badge and Take over, which asks first", () => {
    expect(personLeftText("Mia Member")).toBe("Stopped: Mia Member left the workspace");
    expect(takeOverChannelText("Mia Member")).toBe(
      "This channel sends to where Mia Member set it. Taking it over sends what you may see there.",
    );
    const page = read("pages/[workspace]/dashboard/settings/channels.astro");
    expect(page).toContain("channel.sendsFor.left &&");
    expect(page).toContain("personLeftText(channel.sendsFor.name");
    // Only for people who may manage it: the control plane says so per channel.
    expect(page).toContain("channel.canTakeOver &&");
    expect(page).toContain('data-dialog-open="nz-channel-take-over"');
    expect(page).toContain("takeOverChannelText(channel.sendsFor.name");
    const dialog = read("components/notifications/ChannelDialogs.astro");
    expect(dialog).toContain('data-api="POST /notification-channels/{id}/take-over"');
  });

  test("a schedule's badge and Take over", () => {
    const panel = read("components/services/BackupsPanel.astro");
    expect(panel).toContain("personLeftText(schedule.stopped.name)");
    expect(panel).toContain("schedule.canTakeOver &&");
    expect(panel).toContain('data-api="POST /backup-schedules/{id}/take-over"');
  });

  test("the removal dialog names what stops, and says nothing when nothing does", () => {
    expect(
      stopsOnRemovalText([
        { kind: "channel", name: "Mia alerts" },
        { kind: "schedule", name: "Backups of shop-web-uploads (web)" },
      ]),
    ).toBe(
      "These stop until someone takes them over: Channel Mia alerts, Backups of shop-web-uploads (web).",
    );
    expect(stopsOnRemovalText([])).toBeNull();
    expect(read("components/members/PeopleTab.astro")).toContain(
      'stops: stopsOnRemovalText(member.stops ?? []) ?? ""',
    );
    expect(read("components/members/MemberDialogs.astro")).toContain(
      'data-fill-shown="stops" data-fill-text="stops"',
    );
  });

  test("the bell's cards link to where each can be taken over, and count until it is", () => {
    const channel = stoppedCard("acme", {
      kind: "channel",
      id: "c1",
      name: "Mia alerts",
      serviceId: null,
      personName: "Mia Member",
      place: null,
    });
    expect(channel).toEqual({
      id: "c1",
      title: "Channel Mia alerts",
      line: "Stopped: Mia Member left the workspace",
      href: "/acme/dashboard/settings/channels",
    });
    const schedule = stoppedCard("acme", {
      kind: "schedule",
      id: "s1",
      name: "Backups of shop-web-uploads (web)",
      serviceId: "svc",
      personName: "Mia Member",
      place: { projectId: "p1", environmentId: "e1" },
    });
    expect(schedule.title).toBe("Backups of shop-web-uploads (web)");
    expect(schedule.href).toBe("/acme/dashboard/projects/p1/e1/services/svc/backups");
    expect(standing({ dataset: { invitations: "1", notices: "2" } })).toBe(3);
    expect(standing({ dataset: {} })).toBe(0);
    // Owners and admins only.
    expect(read("lib/page.ts")).toContain(
      "isManager(workspace.role) ? data.stoppedNotices().catch(() => []) : []",
    );
  });
});
