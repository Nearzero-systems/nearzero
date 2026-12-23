import { greetingFirstLine, turnFooter } from "@nearzero/shared/browser";
import { elapsedLabel } from "../lib/agent/turn-model.ts";

/**
 * The sign-in picture's player (spec 45.1, components/auth/AuthShowcase.astro). It scales the
 * console's screen, laid out at the console's own sizes, to the half it sits in, greets with the
 * visitor's own time of day, and plays the Agent's requests one after another: the request typed
 * into the message box on the Agent's home and sent, its session joining the list, each step
 * running and then done with the work line counting, the answer arriving word by word, then its
 * footer and suggestions. Then the next, round and round, for as long as the page is open. With
 * reduced motion it shows the first request done and stays still.
 */

/** The screen's width in console pixels: the folded menu, the sessions list and a 640px chat. */
const WIDE = 53 + 225 + 640;
/** A narrow half shows the chat without the sessions list. */
const NARROW = 53 + 640;
const NARROW_BELOW = 560;
/** How much larger than a plain fit the picture is drawn: its chat column gives up the room, so
 *  the console reads at a size closer to its own and nothing is cut at the edge. */
const ZOOM = 1.2;

const HOME_PAUSE = 1400;
const FOCUS_PAUSE = 350;
const SEND_PAUSE = 500;
const FIRST_STEP_PAUSE = 450;
const WORD_GAP = 45;
const HOLD = 4600;

/** The picture is drawn from this width up (auth.css). */
const drawn = window.matchMedia("(min-width: 1024px)");

const started = new WeakSet<HTMLElement>();

export function initAuthShowcase(): void {
  document.addEventListener("astro:page-load", start);
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
}

function start(): void {
  const show = document.querySelector<HTMLElement>(".nz-show");
  const frame = show?.querySelector<HTMLElement>(".nz-show-window");
  const screen = show?.querySelector<HTMLElement>(".nz-show-screen");
  if (!show || !frame || !screen || started.has(show)) return;
  started.add(show);

  const fit = () => fitScreen(frame, screen);
  fit();
  const resizes = new ResizeObserver(fit);
  resizes.observe(frame);
  document.addEventListener("astro:before-swap", () => resizes.disconnect(), { once: true });

  const first = screen.querySelector("[data-greeting-first]");
  if (first) first.textContent = greetingFirstLine(new Date().getHours(), "Maya");

  const player = new Player(show, screen);
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) player.still();
  else void player.play();
}

/** Scales the screen to fill the window, zoomed in a little, never above the console's own size. */
function fitScreen(frame: HTMLElement, screen: HTMLElement): void {
  const width = frame.clientWidth;
  const height = frame.clientHeight;
  // Below 1024px the picture isn't drawn.
  if (width === 0 || height === 0) return;
  const narrow = width < NARROW_BELOW;
  screen.toggleAttribute("data-narrow", narrow);
  const scale = Math.min(1, (width * ZOOM) / (narrow ? NARROW : WIDE));
  screen.style.width = `${width / scale}px`;
  screen.style.height = `${height / scale}px`;
  screen.style.transform = `scale(${scale})`;
}

class Player {
  private readonly turns: HTMLElement[];
  private readonly thread: HTMLElement | null;
  private readonly composer: HTMLElement | null;
  private readonly typed: HTMLElement | null;
  private readonly greeting: HTMLElement | null;
  private readonly greetings: string[];
  /** Each played session's row moves to the top of the list, above the earlier ones. */
  private order = 0;
  /** The requests played so far, newest last, so older rows can say how long ago. */
  private readonly played: number[] = [];

  constructor(
    private readonly show: HTMLElement,
    private readonly screen: HTMLElement,
  ) {
    this.turns = [...screen.querySelectorAll<HTMLElement>(".nz-show-turn")];
    this.thread = screen.querySelector(".nz-show-thread");
    this.composer = screen.querySelector("[data-composer='home']");
    this.typed = this.composer?.querySelector(".nz-show-typed") ?? null;
    this.greeting = screen.querySelector("[data-greeting-second]");
    this.greetings = parseLines(screen.dataset.greetings);
  }

  /** The first request, done, with nothing moving. */
  still(): void {
    const turn = this.turns[0];
    if (!turn) return;
    this.view("chat");
    this.activate(0);
    this.session(0, "current");
    const steps = this.steps(turn);
    turn.querySelector(".nz-show-steps")?.toggleAttribute("data-on", true);
    for (const step of steps) step.dataset.state = "done";
    this.finish(turn, steps.length);
    turn.querySelector(".nz-show-answer")?.toggleAttribute("data-on", true);
    for (const word of turn.querySelectorAll<HTMLElement>(".nz-show-w"))
      word.toggleAttribute("data-on", true);
    turn.querySelector(".nz-show-foot")?.toggleAttribute("data-on", true);
    turn.querySelector(".nz-show-suggested")?.toggleAttribute("data-on", true);
  }

  async play(): Promise<void> {
    for (let round = 0; ; round += 1) {
      for (let index = 0; index < this.turns.length; index += 1) {
        const line =
          this.greetings[(round * this.turns.length + index + 1) % this.greetings.length];
        if (!(await this.scene(index, line))) return;
      }
    }
  }

  /** One request from the home to its answer; false once the page has gone. */
  private async scene(index: number, greeting: string | undefined): Promise<boolean> {
    const turn = this.turns[index];
    if (!turn) return false;
    this.reset(turn);

    // The Agent's home, then the request typed into the message box.
    this.view("home");
    if (greeting && this.greeting) this.greeting.textContent = greeting;
    if (!(await this.wait(HOME_PAUSE))) return false;
    this.composer?.toggleAttribute("data-focus", true);
    if (!(await this.wait(FOCUS_PAUSE))) return false;
    const ask = turn.querySelector(".nz-show-bubble")?.textContent ?? "";
    for (const [at, character] of [...ask].entries()) {
      if (this.typed) this.typed.textContent = ask.slice(0, at + 1);
      this.composer?.toggleAttribute("data-filled", true);
      if (!(await this.wait(typingGap(character, at)))) return false;
    }
    if (!(await this.wait(SEND_PAUSE))) return false;

    // Sent: the chat, and a session for it at the top of the list.
    this.view("chat");
    this.activate(index);
    this.session(index, "working");
    window.setTimeout(() => this.clearComposer(), 320);
    if (!(await this.wait(FIRST_STEP_PAUSE))) return false;

    // The steps, one at a time, with the work line saying what is running and for how long.
    const status = turn.querySelector<HTMLElement>(".nz-show-status");
    const label = status?.querySelector(".nz-show-status-label");
    const time = status?.querySelector(".nz-show-status-time");
    const steps = this.steps(turn);
    const total = steps.reduce((sum, step) => sum + Number(step.dataset.ms ?? 0), 0);
    const worked = Number(turn.dataset.worked ?? 0);
    const began = performance.now();
    const tick = window.setInterval(() => {
      const share = Math.min(1, (performance.now() - began) / Math.max(total, 1));
      if (time) time.textContent = elapsedLabel(0, Math.floor(worked * share) * 1000) ?? "";
    }, 200);
    if (status) status.dataset.state = "working";
    turn.querySelector(".nz-show-steps")?.toggleAttribute("data-on", true);
    for (const step of steps) {
      step.dataset.state = "running";
      if (label) label.textContent = step.dataset.running ?? "";
      this.follow();
      if (!(await this.wait(Number(step.dataset.ms ?? 800)))) {
        window.clearInterval(tick);
        return false;
      }
      step.dataset.state = "done";
    }
    window.clearInterval(tick);
    this.finish(turn, steps.length);
    this.session(index, "current");

    // The answer, word by word, then its footer and the suggestions.
    if (!(await this.wait(300))) return false;
    turn.querySelector(".nz-show-answer")?.toggleAttribute("data-on", true);
    for (const word of turn.querySelectorAll<HTMLElement>(".nz-show-w")) {
      word.toggleAttribute("data-on", true);
      this.follow();
      if (!(await this.wait(WORD_GAP))) return false;
    }
    if (!(await this.wait(250))) return false;
    turn.querySelector(".nz-show-foot")?.toggleAttribute("data-on", true);
    if (!(await this.wait(250))) return false;
    turn.querySelector(".nz-show-suggested")?.toggleAttribute("data-on", true);
    this.follow();
    return this.wait(HOLD);
  }

  private steps(turn: HTMLElement): HTMLElement[] {
    return [...turn.querySelectorAll<HTMLElement>(".nz-show-step")];
  }

  /** The work line once the turn is over: "Worked for 1m 12s · 7 steps". */
  private finish(turn: HTMLElement, steps: number): void {
    const status = turn.querySelector<HTMLElement>(".nz-show-status");
    if (!status) return;
    status.dataset.state = "done";
    const label = status.querySelector(".nz-show-status-label");
    if (label) {
      label.textContent = turnFooter({
        state: "finished",
        stoppedBy: null,
        workedMs: Number(turn.dataset.worked ?? 0) * 1000,
        steps,
        failedSteps: 0,
      });
    }
  }

  private reset(turn: HTMLElement): void {
    const status = turn.querySelector<HTMLElement>(".nz-show-status");
    if (status) status.dataset.state = "idle";
    for (const part of turn.querySelectorAll(".nz-show-status-label, .nz-show-status-time")) {
      part.textContent = "";
    }
    for (const step of this.steps(turn)) step.dataset.state = "later";
    for (const shown of turn.querySelectorAll("[data-on]")) shown.removeAttribute("data-on");
  }

  private view(name: "home" | "chat"): void {
    this.screen.dataset.view = name;
  }

  private activate(index: number): void {
    this.turns.forEach((turn, at) => {
      turn.toggleAttribute("data-active", at === index);
    });
  }

  /** The session's row: on top, highlighted, with the running dot while the Agent works. */
  private session(index: number, state: "working" | "current"): void {
    const rows = this.screen.querySelectorAll<HTMLElement>(".nz-show-session[data-scene]");
    const row = [...rows].find((candidate) => candidate.dataset.scene === String(index));
    if (!row) return;
    if (state === "working") {
      const at = this.played.indexOf(index);
      if (at >= 0) this.played.splice(at, 1);
      this.played.push(index);
      this.order += 1;
      row.style.order = String(-this.order);
      for (const other of rows) {
        if (other === row || other.dataset.state === "later") continue;
        other.dataset.state = "shown";
        const ago = this.played.length - 1 - this.played.indexOf(Number(other.dataset.scene));
        const when = other.querySelector(".nz-show-session-time");
        if (when) when.textContent = `${Math.max(1, ago)}m`;
      }
      const when = row.querySelector(".nz-show-session-time");
      if (when) when.textContent = "just now";
    }
    row.dataset.state = state;
  }

  private clearComposer(): void {
    if (this.typed) this.typed.textContent = "";
    this.composer?.removeAttribute("data-focus");
    this.composer?.removeAttribute("data-filled");
  }

  /** Keeps the newest line in view, as the chat follows a running turn. */
  private follow(): void {
    if (this.thread) this.thread.scrollTop = this.thread.scrollHeight;
  }

  /** Waits, then says whether the picture is still on the page. */
  /** Waits, and longer while the window is too narrow for the picture: nothing moves unseen. */
  private async wait(ms: number): Promise<boolean> {
    await new Promise((resolve) => window.setTimeout(resolve, ms));
    if (!drawn.matches && this.show.isConnected) {
      await new Promise((resolve) => drawn.addEventListener("change", resolve, { once: true }));
    }
    return this.show.isConnected;
  }
}

/** Typing that reads as a person's: quicker inside words, a beat longer after a space or comma. */
function typingGap(character: string, at: number): number {
  if (character === " ") return 70;
  if (character === "," || character === "?") return 140;
  return 32 + ((at * 7) % 5) * 6;
}

function parseLines(value: string | undefined): string[] {
  try {
    const lines: unknown = JSON.parse(value ?? "[]");
    return Array.isArray(lines)
      ? lines.filter((line): line is string => typeof line === "string")
      : [];
  } catch {
    return [];
  }
}
