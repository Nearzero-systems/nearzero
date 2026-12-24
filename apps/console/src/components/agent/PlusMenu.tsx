import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import type { IconName } from "../../lib/icons.ts";
import { Icon, useAgent, useStore } from "./context.tsx";

/**
 * The message box's "+" menu (spec 19.3): everything the box can add to a message, each one
 * real. "Upload a file" opens the file picker; "Projects" and "Servers" open a list where picking
 * one attaches it to the message, like a file, so the Agent works on exactly that one (picked
 * again, it comes off);
 * "Response mode" switches between Standard and Deep research (19.10); "Agent policies" opens
 * Settings → Agent policies for owners and admins and says who sets them for everyone else.
 *
 * Lists open in place with a way back, so the menu works the same on a phone. Arrow keys move,
 * Right opens a list, Left or Escape goes back, Escape at the top closes, and focus returns to
 * the "+" button.
 */

type View = "root" | "projects" | "servers";

const ITEMS = '[role^="menuitem"]:not([aria-disabled="true"])';

function Item({
  icon,
  label,
  hint,
  onPick,
  next = false,
  disabled = false,
  title,
  href,
  checked,
}: {
  icon?: IconName;
  label: ReactNode;
  hint?: string;
  onPick?: () => void;
  next?: boolean;
  disabled?: boolean;
  title?: string;
  href?: string;
  /** For something that is attached or not: ticked while it is. */
  checked?: boolean;
}) {
  const body = (
    <>
      {icon && <Icon name={icon} size={16} />}
      <span className="nz-plus-label">{label}</span>
      {hint && <span className="nz-plus-hint">{hint}</span>}
      {next && <Icon name="chevron-right" size={14} />}
      {checked && <Icon name="check" size={14} />}
    </>
  );
  if (href && !disabled) {
    return (
      <a role="menuitem" className="nz-menu-item nz-plus-item" href={href} title={title}>
        {body}
      </a>
    );
  }
  return (
    <button
      type="button"
      {...(checked === undefined
        ? { role: "menuitem" }
        : { role: "menuitemcheckbox", "aria-checked": checked })}
      aria-haspopup={next ? "menu" : undefined}
      aria-disabled={disabled ? "true" : undefined}
      className="nz-menu-item nz-plus-item"
      data-next={next ? "true" : undefined}
      title={title}
      onClick={() => {
        if (!disabled) onPick?.();
      }}
    >
      {body}
    </button>
  );
}

/** One of the two response modes, ticked when it is the current one. */
function ModeItem({
  icon,
  label,
  hint,
  checked,
  onPick,
}: {
  icon: IconName;
  label: string;
  hint: string;
  checked: boolean;
  onPick: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={checked}
      className="nz-menu-item nz-plus-item"
      onClick={onPick}
    >
      <span className="nz-plus-tick" aria-hidden="true">
        {checked && <Icon name="check" size={14} />}
      </span>
      <Icon name={icon} size={16} />
      <span className="nz-plus-label">{label}</span>
      <span className="nz-plus-hint">{hint}</span>
    </button>
  );
}

export function PlusMenu({
  anchor,
  button,
  onClose,
  onUpload,
}: {
  anchor: DOMRect;
  button: RefObject<HTMLButtonElement | null>;
  onClose: (refocus: boolean) => void;
  onUpload: () => void;
}) {
  const store = useStore();
  const places = useAgent((state) => state.places);
  const attached = useAgent((state) => state.composer.places);
  const deepResearch = useAgent((state) => state.composer.deepResearch);
  const menu = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<View>("root");
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);

  // Above the "+" button when there is room (the box sits low on the page), otherwise below.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the list changes the menu's height.
  useLayoutEffect(() => {
    const element = menu.current;
    if (!element) return;
    const width = element.offsetWidth;
    const height = element.offsetHeight;
    const viewportWidth = document.documentElement.clientWidth;
    const left = Math.min(Math.max(8, anchor.left), Math.max(8, viewportWidth - width - 8));
    const above = anchor.top - 8 - height;
    const top =
      above >= 8
        ? above
        : Math.min(anchor.bottom + 8, Math.max(8, window.innerHeight - height - 8));
    setPlace({ left, top });
    element.querySelector<HTMLElement>(ITEMS)?.focus();
  }, [anchor, view]);

  useEffect(() => {
    const away = (event: Event) => {
      const target = event.target as Node;
      if (menu.current?.contains(target) || button.current?.contains(target)) return;
      onClose(false);
    };
    const resize = () => onClose(false);
    document.addEventListener("pointerdown", away, true);
    window.addEventListener("resize", resize);
    return () => {
      document.removeEventListener("pointerdown", away, true);
      window.removeEventListener("resize", resize);
    };
  }, [onClose, button]);

  const onKey = (event: KeyboardEvent) => {
    const items = Array.from(menu.current?.querySelectorAll<HTMLElement>(ITEMS) ?? []);
    const at = items.indexOf(document.activeElement as HTMLElement);
    const current = items[at];
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (view === "root") onClose(true);
      else setView("root");
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      items[(at + 1) % items.length]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      items[(at - 1 + items.length) % items.length]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      items.at(-1)?.focus();
    } else if (event.key === "ArrowRight" && current?.dataset.next === "true") {
      event.preventDefault();
      current.click();
    } else if (event.key === "ArrowLeft" && view !== "root") {
      event.preventDefault();
      setView("root");
    } else if (event.key === "Tab") {
      onClose(false);
    }
  };

  // A pick closes the menu and gives the focus back to "+", as a menu does; attaching something
  // then moves it into the message box.
  const pick = (run: () => void) => {
    onClose(true);
    run();
  };

  const list = (kind: "project" | "server") => {
    const entries =
      kind === "project"
        ? places.projects.map((entry) => ({ ...entry, host: false }))
        : places.servers;
    return (
      <>
        <Item
          icon="chevron-left"
          label={kind === "project" ? "Projects" : "Servers"}
          onPick={() => setView("root")}
        />
        <div className="nz-plus-list">
          {entries.length === 0 ? (
            <Item label={kind === "project" ? "No projects yet" : "No servers yet"} disabled />
          ) : (
            entries.map((entry) => (
              <Item
                key={entry.id}
                icon={kind === "project" ? "projects" : "server"}
                label={<span className="nz-plus-name">{entry.name}</span>}
                hint={entry.host && entry.name !== "Nearzero host" ? "Nearzero host" : undefined}
                checked={attached.some((item) => item.kind === kind && item.id === entry.id)}
                onPick={() =>
                  pick(() => store.togglePlace({ kind, id: entry.id, name: entry.name }))
                }
              />
            ))
          )}
        </div>
      </>
    );
  };

  return createPortal(
    <div
      ref={menu}
      role="menu"
      aria-label={
        view === "projects" ? "Projects" : view === "servers" ? "Servers" : "Add to your message"
      }
      className="nz-pop nz-plus-menu"
      style={{ position: "fixed", left: place?.left ?? -9999, top: place?.top ?? -9999 }}
      onKeyDown={onKey}
    >
      {view === "root" ? (
        <>
          <Item icon="paperclip" label="Upload a file" onPick={() => pick(onUpload)} />
          <Item icon="projects" label="Projects" next onPick={() => setView("projects")} />
          <Item icon="servers" label="Servers" next onPick={() => setView("servers")} />
          <hr className="nz-menu-sep" />
          <p className="nz-plus-section" id="nz-plus-mode">
            Response mode
          </p>
          <fieldset className="nz-plus-group" aria-labelledby="nz-plus-mode">
            <ModeItem
              checked={!deepResearch}
              icon="bolt"
              label="Standard"
              hint="Everyday tasks"
              onPick={() => pick(() => deepResearch && store.toggleResearch())}
            />
            <ModeItem
              checked={deepResearch}
              icon="research"
              label="Deep research"
              hint="Searches the web"
              onPick={() => pick(() => !deepResearch && store.toggleResearch())}
            />
          </fieldset>
          <hr className="nz-menu-sep" />
          {places.canManagePolicies && places.policiesHref ? (
            <Item icon="shield" label="Agent policies" next href={places.policiesHref} />
          ) : (
            <Item
              icon="shield"
              label="Agent policies"
              hint="Set by admins"
              disabled
              title="Owners and admins decide what the Agent may change, in Settings → Agent policies."
            />
          )}
        </>
      ) : (
        list(view === "projects" ? "project" : "server")
      )}
    </div>,
    document.body,
  );
}
