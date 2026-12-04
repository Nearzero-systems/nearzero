import { describe, expect, test } from "bun:test";
import {
  nameRedactor,
  namesRedactor,
  UNSEEN_SERVER_WORDS,
  UNSEEN_WORDS,
} from "../src/access/redact.ts";
import type { StoredEvent } from "../src/agent/events.ts";
import { redactTextRuns, streamViewFor } from "../src/agent/sessions.ts";

/**
 * Spec 32.23a: redaction ignores letter case, covers every kind a shared chat can name, and
 * finds a name even when the Agent's words were saved in pieces that split it.
 */

describe("redaction in any letter case", () => {
  test("a hidden server's name goes however it is written; the given one stays", () => {
    const redact = nameRedactor(["Zulusrv"], UNSEEN_SERVER_WORDS, ["Nolimit"]);
    expect(redact("zulusrv refused, see Zulusrv and ZULUSRV; Nolimit is fine")).toBe(
      "another server refused, see another server and another server; Nolimit is fine",
    );
    // A label inside an address the reader was given belongs to that address.
    expect(redact("web.zulusrv.example.com")).toBe("web.zulusrv.example.com");
    // A sentence's full stop is not a dotted name.
    expect(redact("It runs on zulusrv.")).toBe("It runs on another server.");
  });

  test("each kind has its own stand-in, a name kept for one kind stays for all", () => {
    const redact = namesRedactor(
      [
        { name: "Superblocks", stand: UNSEEN_WORDS.server },
        { name: "198.51.100.32", stand: UNSEEN_WORDS.address },
        { name: "zuluproj", stand: UNSEEN_WORDS.project },
        { name: "qa-zulu", stand: UNSEEN_WORDS.environment },
        { name: "zuluweb", stand: UNSEEN_WORDS.service },
        { name: "shop.example.org", stand: UNSEEN_WORDS.hostname },
        { name: "Zuludest", stand: UNSEEN_WORDS.backup_destination },
        { name: "Zuluchan", stand: UNSEEN_WORDS.notification_channel },
        { name: "zulu-zone.example.net", stand: UNSEEN_WORDS.dns_zone },
        { name: "Zulukey", stand: UNSEEN_WORDS.ssh_key },
        // A hidden service called like the given project stays: the reader has "alphaproj".
        { name: "alphaproj", stand: UNSEEN_WORDS.service },
      ],
      ["alphaproj"],
    );
    expect(
      redact(
        "SUPERBLOCKS (198.51.100.32) runs ZuluProj / QA-ZULU / Zuluweb at Shop.Example.Org, " +
          "backed up to zuludest, alerting zuluchan, in ZULU-ZONE.example.net, signed in with zulukey; alphaproj too.",
      ),
    ).toBe(
      "another server (another server's address) runs another project / another environment / another service at another service's address, " +
        "backed up to another destination, alerting another channel, in another DNS zone, signed in with another SSH key; alphaproj too.",
    );
  });
});

function textEvent(seq: number, delta: string): StoredEvent {
  return { turnId: "t", seq, type: "text", data: { delta } };
}

function stepEvent(seq: number): StoredEvent {
  return { turnId: "t", seq, type: "step.finished", data: { id: "s1", status: "done" } };
}

describe("a name split across saved pieces of text", () => {
  const redact = nameRedactor(["Superblocks"]);
  const events = [
    textEvent(1, "It runs on Super"),
    textEvent(2, "BLOCKS now"),
    stepEvent(3),
    textEvent(4, "and superblocks"),
  ];

  test("a chat read later gets each run of text redacted whole", () => {
    const items = events.map((event) => ({ event, data: { ...event.data } }));
    const touched = { hidden: false };
    redactTextRuns(items, redact, touched);
    expect(items.map((item) => item.data.delta ?? null)).toEqual([
      "It runs on another server now",
      "",
      null,
      "and another server",
    ]);
    expect(touched.hidden).toBe(true);
  });

  test("the live stream holds the text and sends it whole before the next step", () => {
    const view = streamViewFor((event) => event.data, redact);
    const sent = events.flatMap((event) => view(event));
    const words = sent
      .filter((item) => item.type === "text")
      .map((item) => item.data.delta)
      .join("");
    expect(words).toBe("It runs on another server now");
    expect(JSON.stringify(sent)).not.toMatch(/super|blocks/i);
    expect(sent.at(-1)).toEqual({ type: "text", data: { delta: "" } });
    // A turn that ends on words sends them whole before the stream ends.
    expect(view.flush()).toEqual([{ type: "text", data: { delta: "and another server" } }]);
    expect(view.flush()).toEqual([]);
    // The held words go out just before the step that ended them.
    const step = sent.findIndex((item) => item.type === "step.finished");
    expect(sent[step - 1]).toEqual({
      type: "text",
      data: { delta: "It runs on another server now" },
    });
  });

  test("the author's own stream goes out as it was saved", () => {
    const view = streamViewFor((event) => event.data, null);
    expect(events.flatMap((event) => view(event)).map((item) => item.data.delta ?? null)).toEqual([
      "It runs on Super",
      "BLOCKS now",
      null,
      "and superblocks",
    ]);
  });
});
