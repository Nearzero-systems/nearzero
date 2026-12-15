import { useEffect, useRef, useState } from "react";
import { Composer } from "./Composer.tsx";
import { Conversation } from "./Conversation.tsx";
import { Icon, StoreContext, useAgent, useStore } from "./context.tsx";
import { Home } from "./Home.tsx";
import { SessionsPanel } from "./Sessions.tsx";
import { AgentStore, type Initial } from "./store.ts";

/**
 * The Agent page (spec 19.1, 21.10): the sessions list on the left and the chat beside it. An
 * empty chat holds the message box right under the greeting; once there is a conversation the
 * box docks at the bottom. Under 720px the list slides over the chat from the left, opened from
 * the history button in the 34px row (spec 19.5, 21.8). While it is open the chat behind it is
 * inert, as the page is behind any other sheet: no pointer, key or screen reader reaches it
 * (spec 32.23c). Escape stops a running answer when no other field or dialog has focus (spec
 * 19.6).
 */

/** Where the sessions list is a slide-over rather than a column (styles/agent.css). */
const SLIDE_OVER = "(max-width: 719.98px)";

function useSlideOverWidth(): boolean {
  const [matches, setMatches] = useState(false);
  useEffect(() => {
    const query = window.matchMedia(SLIDE_OVER);
    const update = () => setMatches(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return matches;
}

function editableOtherThanComposer(element: Element | null): boolean {
  if (!element || element === document.body) return false;
  if (element.matches("[data-composer-input]")) return false;
  return element.matches("input, textarea, select, [contenteditable=''], [contenteditable='true']");
}

function useEscapeToStop() {
  const store = useStore();
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (
        document.querySelector(
          'dialog[open], .nz-session-menu:not([data-motion="out"]), .nz-dropdown-panel:not([data-motion="out"])',
        )
      )
        return;
      if (editableOtherThanComposer(document.activeElement)) return;
      if (!store.workingTurn()) return;
      event.preventDefault();
      store.stop();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [store]);
}

function SessionsSheet() {
  const store = useStore();
  const open = useAgent((state) => state.sheetOpen);
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    // What opened the list: the history button, which the chat behind the list going inert may
    // already have taken focus from by now.
    const active = document.activeElement;
    const opener =
      active instanceof HTMLElement && active !== document.body
        ? active
        : document.querySelector<HTMLElement>("[data-sheet-opener]");
    panel.current?.querySelector<HTMLElement>("a, button")?.focus();
    const onKey = (event: KeyboardEvent) => {
      // A dialog opened over the list (the phone menu sheet, from the header) closes first:
      // taking its Escape here would close the list behind it and leave the dialog open.
      if (event.key !== "Escape" || document.querySelector("dialog[open]")) return;
      event.preventDefault();
      store.setSheet(false);
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      // Closed: focus goes back to the history button, unless something else took it (the
      // message box, after picking a session or starting a new one).
      const active = document.activeElement;
      const lost = !active || active === document.body || panel.current?.contains(active);
      if (lost && opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [open, store]);
  return (
    <div
      className="nz-sheet-layer"
      data-open={open ? "true" : "false"}
      aria-hidden={open ? undefined : "true"}
    >
      {/* For the pointer only, like a dialog's backdrop: keys and screen readers have the
          panel's own Close button and Escape. */}
      <button
        type="button"
        className="nz-sheet-backdrop"
        aria-hidden="true"
        tabIndex={-1}
        onClick={() => store.setSheet(false)}
      />
      <div
        ref={panel}
        className="nz-sheet-panel"
        role="dialog"
        aria-modal="true"
        aria-label="Chat history"
        inert={!open}
      >
        <div className="nz-sheet-head">
          <span className="nz-subtitle">Chat history</span>
          <button
            type="button"
            className="nz-btn nz-btn--icon"
            aria-label="Close chat history"
            onClick={() => store.setSheet(false)}
          >
            <Icon name="close" />
          </button>
        </div>
        <SessionsPanel variant="sheet" />
      </div>
    </div>
  );
}

function Chat() {
  const store = useStore();
  const empty = useAgent((state) => state.chat.turns.length === 0 && !state.chat.loading);
  const loading = useAgent((state) => state.chat.loading);
  const sheetOpen = useAgent((state) => state.sheetOpen);
  const slideOver = useSlideOverWidth();
  useEscapeToStop();
  // From 720px the list is a column again, so a slide-over left open closes.
  useEffect(() => {
    if (sheetOpen && !slideOver) store.setSheet(false);
  }, [sheetOpen, slideOver, store]);
  // Everything in the chat but the slide-over itself is behind it while it is open.
  const behind = sheetOpen && slideOver;
  return (
    <section className="nz-chat" data-empty={empty ? "true" : "false"} aria-label="Chat">
      {/* Phones: a 34px row with icon-only history and new-session buttons (spec 21.10). */}
      <div className="nz-chat-bar" inert={behind}>
        <button
          type="button"
          className="nz-btn nz-btn--icon"
          title="Chat history"
          data-sheet-opener
          onClick={() => store.setSheet(true)}
        >
          <Icon name="history" />
          <span className="nz-visually-hidden">Chat history</span>
        </button>
        <button
          type="button"
          className="nz-btn nz-btn--icon"
          title="New session"
          onClick={() => store.newSession()}
        >
          <Icon name="edit" />
          <span className="nz-visually-hidden">New session</span>
        </button>
      </div>
      <div className="nz-scene" aria-hidden="true">
        <div className="nz-moon" />
      </div>
      {loading ? (
        <div className="nz-chat-scroll" inert={behind}>
          <div className="nz-thread nz-thread--loading">
            <span className="nz-spinner" role="img" aria-label="Loading" />
          </div>
        </div>
      ) : empty ? (
        <div className="nz-chat-scroll" inert={behind}>
          <Home composer={<Composer placement="home" />} />
        </div>
      ) : (
        <Conversation inert={behind} />
      )}
      {!empty && <Composer placement="dock" inert={behind} />}
      <SessionsSheet />
    </section>
  );
}

export default function AgentApp({ initial }: { initial: Initial }) {
  const [store] = useState(() => new AgentStore(initial));
  useEffect(() => {
    store.start();
    return () => store.dispose();
  }, [store]);
  return (
    <StoreContext.Provider value={store}>
      <div className="nz-agent" data-agent-app>
        <aside className="nz-secondary nz-secondary--sessions" aria-label="Sessions">
          <SessionsPanel variant="column" />
        </aside>
        <Chat />
      </div>
    </StoreContext.Provider>
  );
}
