import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { type DeploySummaryRow, deploySummary } from "../../lib/agent/deploy-summary.ts";
import {
  clipQuote,
  fileSize,
  foldResult,
  questionFolds,
  shortReason,
} from "../../lib/agent/folding.ts";
import { foldSteps, type StepGroup, visibleSteps } from "../../lib/agent/step-groups.ts";
import {
  copyTextOf,
  editVisible,
  elapsedLabel,
  isWorking,
  retryVisible,
  statusLabel,
  suggestionsVisible,
} from "../../lib/agent/turn-model.ts";
import type { PermissionCard, PersonMessage, StepPart, TurnModel } from "../../lib/agent/types.ts";
import { fullDate, fullLocalDate, messageTime, pastTime, shortPastTime } from "../../lib/time.ts";
import { Icon, useAgent, useNow, useStore, workspacePath } from "./context.tsx";
import { FormSlot } from "./forms.tsx";
import { Markdown } from "./Markdown.tsx";
import { Expand, useHeightChange } from "./motion.tsx";

/**
 * The conversation (spec 19.4, 19.6, 35.2): questions on the right in rounded bubbles with their
 * time and Copy; answers led by the work line (the Agent's mark, what it is doing and for how
 * long, then "Worked for 1m 26s · 5 steps"), with their steps in line as lists under a hairline
 * and the words in Markdown; Copy, Retry and Edit under them, the permission card, suggested
 * follow-ups, "Ask Agent" on selected answer text, and following new text until the person
 * scrolls up. Any scroll up stops following at
 * once, by wheel, touch, keys or the scroll bar, so text streaming in can't pull the view back
 * down before the person gets anywhere (spec 32.23c).
 */

/** Keys that scroll the chat up when focus is in it. */
const UP_KEYS = new Set(["ArrowUp", "PageUp", "Home"]);

// ---- The person's message

function Attachments({ files, places }: Pick<PersonMessage, "files" | "places">) {
  if (files.length + places.length === 0) return null;
  return (
    <div className="nz-q-files">
      {places.map((place) => (
        <span
          key={`${place.kind}:${place.id || place.name}`}
          className="nz-file-chip"
          title={place.name}
          data-place={place.kind}
        >
          <Icon name={place.kind === "project" ? "projects" : "server"} />
          <span className="nz-file-name">{place.name}</span>
        </span>
      ))}
      {files.map((file) =>
        file.kind === "image" && file.url ? (
          <a
            key={file.id}
            href={file.url}
            target="_blank"
            rel="noopener noreferrer"
            className="nz-q-thumb"
            title={file.name}
          >
            <img src={file.url} alt={file.name} loading="lazy" />
          </a>
        ) : file.url ? (
          <a
            key={file.id}
            href={file.url}
            className="nz-file-chip"
            download={file.name}
            title={file.notice ?? file.name}
          >
            <Icon name="docs" />
            <span className="nz-file-name">{file.name}</span>
            <span className="nz-file-size">{fileSize(file.sizeBytes)}</span>
          </a>
        ) : (
          // Someone else's file this viewer can't open: its name, and why (32.23a).
          <span key={file.id} className="nz-file-chip" title={file.name} data-file-locked="">
            <Icon name="docs" />
            <span className="nz-file-name">{file.name}</span>
            {file.notice && <span className="nz-file-note">{file.notice}</span>}
          </span>
        ),
      )}
    </div>
  );
}

/** The person's time zone: the first paint's (the `nz_tz` cookie), then the browser's own. */
function useLocalZone(): string | undefined {
  const first = useAgent((state) => state.timeZone);
  const [zone, setZone] = useState(first);
  useEffect(() => {
    try {
      setZone(Intl.DateTimeFormat().resolvedOptions().timeZone || first);
    } catch {
      // A browser without time zone support keeps the first paint's zone.
    }
  }, [first]);
  return zone;
}

/**
 * When a message was sent or an answer finished (spec 35.2), in the person's own time zone:
 * "45 seconds ago" … "3 hours ago", then "Yesterday, 4:12 PM", then "3 days ago"; the full date
 * on hover. It keeps itself current: every 5 seconds in its first minute, every 30 in its first
 * hour, then every 5 minutes.
 */
function MessageTime({ at, className }: { at: string; className: string }) {
  const renderedAt = useAgent((state) => state.renderedAt);
  const zone = useLocalZone();
  const when = Date.parse(at);
  const [now, setNow] = useState(renderedAt);
  useEffect(() => {
    if (!Number.isFinite(when)) return;
    let timer = 0;
    const tick = () => {
      const current = Date.now();
      setNow(current);
      const age = current - when;
      timer = window.setTimeout(tick, age < 60_000 ? 5_000 : age < 3_600_000 ? 30_000 : 300_000);
    };
    tick();
    return () => window.clearTimeout(timer);
  }, [when]);
  if (!Number.isFinite(when)) return null;
  const date = new Date(when);
  return (
    <time className={className} dateTime={at} title={fullLocalDate(date, zone)}>
      {messageTime(date, new Date(now), zone)}
    </time>
  );
}

/** Under a question: when it was sent, always, and Copy on hover or focus (spec 35.2). */
function QuestionMeta({ message }: { message: PersonMessage }) {
  return (
    <div className="nz-q-meta">
      <MessageTime at={message.createdAt} className="nz-q-time" />
      {message.text && (
        <button
          type="button"
          className="nz-btn nz-btn--ghost nz-btn--icon nz-q-copy"
          data-copy={message.text}
          aria-label="Copy the message"
          title="Copy"
        >
          <Icon name="copy" size={14} />
        </button>
      )}
    </div>
  );
}

function Question({ message }: { message: PersonMessage }) {
  const long = questionFolds(message.text);
  const [open, setOpen] = useState(false);
  const [bubble, change] = useHeightChange<HTMLDivElement>();
  return (
    <div className="nz-question">
      <div className="nz-bubble" ref={bubble}>
        {message.quote && (
          <blockquote className="nz-q-quote">
            {message.quote.length > 280 ? `${message.quote.slice(0, 280)}…` : message.quote}
          </blockquote>
        )}
        <Attachments files={message.files} places={message.places} />
        {message.text &&
          (long ? (
            <button
              type="button"
              className="nz-q-fold"
              aria-expanded={open}
              onClick={() => change(() => setOpen((value) => !value))}
            >
              <span className="nz-q-text" data-open={open ? "true" : "false"}>
                {message.text}
              </span>
              <span className="nz-q-more">{open ? "Show less" : "Show more"}</span>
            </button>
          ) : (
            <p className="nz-q-text">{message.text}</p>
          ))}
      </div>
      <QuestionMeta message={message} />
    </div>
  );
}

// ---- Steps

const CHIP: Partial<Record<StepPart["state"], string>> = {
  failed: "Failed",
  stopped: "Stopped",
  needs_permission: "Needs permission",
};

/** A step's state as a small round mark: a tick, a cross, a square, a lock or a spinner. */
function StepIcon({ state }: { state: StepPart["state"] }) {
  if (state === "running")
    return <span className="nz-action-spinner" aria-label="Running" role="img" />;
  if (state === "needs_permission") return <Icon name="lock" label={CHIP[state]} size={14} />;
  const label = CHIP[state] ?? "Done";
  return (
    <svg
      viewBox="0 0 16 16"
      width={15}
      height={15}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      role="img"
      aria-label={label}
    >
      <circle cx="8" cy="8" r="6" />
      {state === "succeeded" && <path d="M5.6 8.2l1.6 1.6 3.2-3.4" />}
      {state === "failed" && <path d="M6 6l4 4M10 6l-4 4" />}
      {state === "stopped" && (
        <rect x="6" y="6" width="4" height="4" rx="0.6" fill="currentColor" stroke="none" />
      )}
    </svg>
  );
}

/**
 * The deployments a "List deployments" step found (spec 32.18): each description on one line,
 * cut with an ellipsis, with the short commit and trigger after it never cut; the whole line on
 * hover and, wrapped, on keyboard focus of its row (operations.css).
 */
function DeploySummary({ rows }: { rows: DeploySummaryRow[] }) {
  const now = useNow();
  return (
    <ul className="nz-action-deploys" aria-label="Deployments">
      {rows.map((row, index) => (
        // biome-ignore lint/a11y/noNoninteractiveTabindex: focus shows the row's whole description.
        // biome-ignore lint/suspicious/noArrayIndexKey: rows are positional, in the result's order.
        <li key={index} className="nz-action-deploy" tabIndex={0}>
          <span className="nz-deploy-desc" title={row.full} data-deploy-desc="">
            <span className="nz-deploy-desc-text">{row.message}</span>
            {(row.commit || row.trigger) && (
              <span className="nz-deploy-desc-meta">
                {row.commit && (
                  <>
                    {" · "}
                    <span className="nz-code">{row.commit}</span>
                  </>
                )}
                {row.trigger && ` · ${row.trigger}`}
              </span>
            )}
          </span>
          {row.status && (
            <span className="nz-action-deploy-status" data-status={row.tone}>
              {row.status}
            </span>
          )}
          {row.at && (
            <span
              className="nz-action-deploy-time"
              title={`${pastTime(row.at, now)} · ${fullDate(row.at)}`}
            >
              {shortPastTime(row.at, now)}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

const StepRow = memo(function StepRow({ step }: { step: StepPart }) {
  const [open, setOpen] = useState(false);
  const [full, setFull] = useState(false);
  const [box, change] = useHeightChange<HTMLLIElement>();
  const expandable = Boolean(step.reason || step.result);
  const result = step.result ? foldResult(step.result, full) : null;
  const reasonUnder = step.state === "failed" && !open ? shortReason(step.reason) : null;
  const { capability, state, result: raw } = step;
  const deploys = useMemo(
    () => deploySummary({ capability, state, result: raw }),
    [capability, state, raw],
  );
  const chip = CHIP[step.state];
  const head = (
    <>
      <span className={`nz-action-icon nz-action-icon--${step.state}`}>
        <StepIcon state={step.state} />
      </span>
      <span className="nz-action-label">{step.label}</span>
      {step.target && <span className="nz-action-target">{step.target}</span>}
      {chip && <span className={`nz-action-chip nz-action-chip--${step.state}`}>{chip}</span>}
      {expandable && <Icon name={open ? "chevron-down" : "chevron-right"} size={14} />}
    </>
  );
  return (
    <li className="nz-action" data-state={step.state} ref={box}>
      {expandable ? (
        <button
          type="button"
          className="nz-action-row"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          {head}
        </button>
      ) : (
        <div className="nz-action-row">{head}</div>
      )}
      {reasonUnder && <p className="nz-action-reason">{reasonUnder}</p>}
      {deploys && <DeploySummary rows={deploys} />}
      <Expand open={open}>
        <div className="nz-action-detail">
          {step.reason && <p className="nz-action-reason nz-action-reason--full">{step.reason}</p>}
          {result && (
            <>
              {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling box needs focus for keyboard scrolling. */}
              <pre className="nz-action-result" tabIndex={0}>
                {result.shown}
              </pre>
              {result.folded ? (
                <button
                  type="button"
                  className="nz-code-more"
                  onClick={() => change(() => setFull(true))}
                >
                  Show more ({result.hiddenLines} more {result.hiddenLines === 1 ? "line" : "lines"}
                  )
                </button>
              ) : full ? (
                <button
                  type="button"
                  className="nz-code-more"
                  onClick={() => change(() => setFull(false))}
                >
                  Show less
                </button>
              ) : null}
              {(result.capped || step.resultTruncated) && (
                <p className="nz-action-note">The result is cut at 6,000 characters.</p>
              )}
            </>
          )}
        </div>
      </Expand>
    </li>
  );
});

/**
 * A run of steps as one list under a hairline (spec 35.2), like the website's demo: a round tick,
 * what the step did and its target. A long run shows its last steps, with the earlier ones a
 * click away; it keeps that choice as the run grows.
 */
const StepRun = memo(function StepRun({ group }: { group: StepGroup }) {
  const [all, setAll] = useState(false);
  const { hidden, shown } = visibleSteps(group.steps, all);
  return (
    <ol className="nz-steplist" aria-label="Steps">
      {hidden > 0 && (
        <li className="nz-steplist-more">
          <button type="button" className="nz-steplist-more-button" onClick={() => setAll(true)}>
            <Icon name="chevron-right" size={14} />
            <span>
              {hidden} earlier {hidden === 1 ? "step" : "steps"}
            </span>
          </button>
        </li>
      )}
      {shown.map((step) => (
        <StepRow key={step.key} step={step} />
      ))}
    </ol>
  );
});

// ---- The work line and the Agent's mark

/** The Agent's mark, nine dots; they pulse while it works (spec 35.2). */
function AgentMark() {
  return (
    <span className="nz-mark" aria-hidden="true">
      <i />
      <i />
      <i />
      <i />
      <i />
      <i />
      <i />
      <i />
      <i />
    </span>
  );
}

/**
 * The line that leads an answer (spec 35.2), as in the website's demo. While the Agent works:
 * its mark pulsing, what it is doing (a light passes over the words), three dots, the time it
 * has taken and how to stop it. Waiting for an answer, the mark rests and the timer stops.
 * Done: the mark and the turn's footer, "Worked for 1m 26s · 5 steps".
 */
function WorkLine({ turn, working }: { turn: TurnModel; working: boolean }) {
  const renderedAt = useAgent((state) => state.renderedAt);
  const [now, setNow] = useState(renderedAt);
  useEffect(() => {
    if (!working) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [working]);
  if (!working) {
    if (!turn.footer) return null;
    return (
      <div className="nz-status" data-state="done">
        <AgentMark />
        <span className="nz-status-label">{turn.footer}</span>
      </div>
    );
  }
  const label = statusLabel(turn) ?? "Thinking";
  const waiting = turn.status?.kind === "waiting";
  const elapsed = waiting ? null : elapsedLabel(turn.workingSince, now);
  return (
    <div
      className="nz-status"
      role="status"
      aria-live="polite"
      data-state={waiting ? "waiting" : "working"}
    >
      <AgentMark />
      <span className="nz-status-label">{label}</span>
      {!waiting && (
        <span className="nz-status-dots" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
      )}
      {elapsed && <span className="nz-status-time">{elapsed}</span>}
      {!waiting && turn.state === "working" && <span className="nz-status-esc">esc to stop</span>}
    </div>
  );
}

// ---- Permission card (spec 19.9)

function Permission({
  turn,
  card,
  mine,
}: {
  turn: TurnModel;
  card: PermissionCard;
  mine: boolean;
}) {
  const store = useStore();
  const workspace = useAgent((state) => state.workspace);
  const canAllowPolicies = useAgent((state) => state.home.can.allowPolicies);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const settings = workspacePath(
    workspace,
    card.settingsPath || "/dashboard/settings/agent-policies",
  );
  const message = card.message || `The Agent needs permission: "${card.policyLabel}".`;
  return (
    <section className="nz-permission" aria-label="Permission needed">
      <header className="nz-permission-head">
        <Icon name="lock" />
        <span>{message}</span>
      </header>
      {card.production ? (
        <p className="nz-chatform-text">
          Production changes are turned on in Agent policies, with a typed confirmation.
        </p>
      ) : !canAllowPolicies || !card.canAllow ? (
        <p className="nz-chatform-text">
          Owners and admins decide what the Agent may do. Ask one to allow it in Settings → Agent
          policies.
        </p>
      ) : null}
      {error && (
        <p className="nz-inline-error" role="alert">
          <Icon name="alert" />
          <span>{error}</span>
        </p>
      )}
      <div className="nz-chatform-actions">
        {card.allowed ? (
          <span className="nz-chatform-done">
            <Icon name="check" />
            <span>Allowed</span>
          </span>
        ) : (
          card.canAllow &&
          canAllowPolicies &&
          mine &&
          !card.production && (
            <button
              type="button"
              className="nz-btn nz-btn--primary"
              disabled={busy || isWorking(turn)}
              onClick={async () => {
                setBusy(true);
                setError(null);
                const problem = await store.allow(turn.id, card.policy);
                setBusy(false);
                if (problem) setError(problem);
              }}
            >
              {busy ? "Allowing…" : "Allow and continue"}
            </button>
          )
        )}
        <a className="nz-btn nz-btn--ghost" href={settings}>
          Agent policies
        </a>
      </div>
    </section>
  );
}

// ---- One turn

interface TurnProps {
  turn: TurnModel;
  isLast: boolean;
  mine: boolean;
  authorName: string | null;
}

const Turn = memo(function Turn({ turn, isLast, mine, authorName }: TurnProps) {
  const store = useStore();
  const working = isWorking(turn) || !turn.accepted;
  const copy = copyTextOf(turn);
  const waitingFormId =
    turn.live && turn.state === "waiting"
      ? [...turn.parts].reverse().find((part) => part.kind === "form" && !part.answered)?.key
      : undefined;
  const showRetry = retryVisible(turn, isLast, mine);
  const showEdit = editVisible(turn, isLast, mine);
  const pieces = useMemo(() => foldSteps(turn.parts), [turn.parts]);
  return (
    <article
      className="nz-turn"
      data-live={working ? "true" : "false"}
      data-last={isLast ? "true" : "false"}
      data-turn={turn.id}
    >
      <Question message={turn.message} />
      <div className="nz-answer">
        <WorkLine turn={turn} working={working} />
        {pieces.map((part) => {
          switch (part.kind) {
            case "steps":
              return <StepRun key={part.key} group={part} />;
            case "text":
              return (
                <div key={part.key} className="nz-answer-text" data-answer-text>
                  <Markdown text={part.text} />
                </div>
              );
            case "form":
              return (
                <FormSlot
                  key={part.key}
                  turn={turn}
                  part={part}
                  active={mine && part.key === waitingFormId}
                  authorName={authorName}
                />
              );
            case "notice":
              return (
                <p key={part.key} className="nz-notice">
                  <Icon name="info" />
                  <span>{part.text}</span>
                </p>
              );
            case "error":
              return (
                <p key={part.key} className="nz-answer-error" role="alert">
                  <Icon name="alert" />
                  <span>{part.message}</span>
                </p>
              );
            default:
              return null;
          }
        })}
        {turn.sendError && (
          <p className="nz-answer-error" role="alert">
            <Icon name="alert" />
            <span>{turn.sendError}</span>
          </p>
        )}
        {turn.permissions.map((card) => (
          <Permission key={card.stepId || card.policy} turn={turn} card={card} mine={mine} />
        ))}
        {!working && (turn.finishedAt || copy || showRetry || showEdit) && (
          <footer className="nz-turn-foot">
            {turn.finishedAt && <MessageTime at={turn.finishedAt} className="nz-turn-time" />}
            <span className="nz-turn-actions">
              {copy && (
                <button
                  type="button"
                  className="nz-btn nz-btn--ghost nz-btn--icon nz-turn-action"
                  data-copy={copy}
                  aria-label="Copy"
                  data-tip="Copy"
                >
                  <Icon name="copy" size={15} />
                </button>
              )}
              {copy && mine && (
                <button
                  type="button"
                  className="nz-btn nz-btn--ghost nz-btn--icon nz-turn-action"
                  aria-label="Reply"
                  data-tip="Reply"
                  onClick={() => store.setQuote(clipQuote(copy))}
                >
                  <Icon name="reply" size={15} />
                </button>
              )}
              {showRetry && (
                <button
                  type="button"
                  className="nz-btn nz-btn--ghost nz-btn--icon nz-turn-action"
                  aria-label="Retry"
                  data-tip="Ask again"
                  onClick={() => void store.retry(turn)}
                >
                  <Icon name="refresh" size={15} />
                </button>
              )}
              {showEdit && (
                <button
                  type="button"
                  className="nz-btn nz-btn--ghost nz-btn--icon nz-turn-action"
                  aria-label="Edit"
                  data-tip="Edit your question"
                  onClick={() => store.edit(turn)}
                >
                  <Icon name="edit" size={15} />
                </button>
              )}
            </span>
          </footer>
        )}
        {suggestionsVisible(turn, isLast) && mine && (
          <section className="nz-suggested" aria-label="Suggested">
            <span className="nz-suggested-label">Suggested</span>
            <div className="nz-suggested-list">
              {turn.suggestions.map((item) => (
                <button
                  key={item}
                  type="button"
                  className="nz-btn nz-btn--outline nz-suggestion"
                  onClick={() => void store.send(item)}
                >
                  <span>{item}</span>
                  <Icon name="arrow-right" size={14} />
                </button>
              ))}
            </div>
          </section>
        )}
      </div>
    </article>
  );
});

// ---- The toolbar over selected text (spec 19.4, 35.2)

/** How far the toolbar keeps from the window's edges, and its height with its gap. */
const TOOLBAR_EDGE = 110;
const TOOLBAR_LIFT = 46;

/**
 * Selected words in an answer or a question bring up a small dark toolbar above them, once the
 * pointer lets go (or as the keyboard selects): "Ask Agent" quotes them into the message box,
 * Copy copies them. It sits below the words when there is no room above, and goes away when the
 * selection does or the chat scrolls.
 */
function AskAboutSelection({ scroller }: { scroller: HTMLElement | null }) {
  const store = useStore();
  const canAsk = useAgent((state) => (state.chat.session ? state.chat.session.mine : true));
  const [spot, setSpot] = useState<{ x: number; top: number; text: string } | null>(null);
  useEffect(() => {
    if (!scroller) return;
    let pressed = false;
    const update = () => {
      const selection = window.getSelection();
      if (pressed || !selection || selection.isCollapsed || selection.rangeCount === 0) {
        setSpot(null);
        return;
      }
      const range = selection.getRangeAt(0);
      const container =
        range.commonAncestorContainer instanceof Element
          ? range.commonAncestorContainer
          : range.commonAncestorContainer.parentElement;
      const message = container?.closest(".nz-answer, .nz-bubble");
      const text = selection.toString().trim();
      if (!message || !scroller.contains(message) || text === "") {
        setSpot(null);
        return;
      }
      const box = range.getBoundingClientRect();
      const width = document.documentElement.clientWidth;
      const center = box.left + box.width / 2;
      const above = box.top - TOOLBAR_LIFT;
      setSpot({
        x: Math.min(Math.max(center, TOOLBAR_EDGE), width - TOOLBAR_EDGE),
        top: above >= 8 ? above : Math.min(box.bottom + 8, window.innerHeight - TOOLBAR_LIFT),
        text,
      });
    };
    const down = (event: PointerEvent) => {
      if ((event.target as Element | null)?.closest?.(".nz-ask-selection")) return;
      pressed = true;
      setSpot(null);
    };
    const up = () => {
      if (!pressed) return;
      pressed = false;
      // The selection settles after the pointer lets go (a double click picks a word then).
      window.setTimeout(update, 0);
    };
    const onScroll = () => setSpot(null);
    document.addEventListener("selectionchange", update);
    document.addEventListener("pointerdown", down);
    document.addEventListener("pointerup", up);
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      document.removeEventListener("selectionchange", update);
      document.removeEventListener("pointerdown", down);
      document.removeEventListener("pointerup", up);
      scroller.removeEventListener("scroll", onScroll);
    };
  }, [scroller]);
  if (!spot) return null;
  const done = () => {
    window.getSelection()?.removeAllRanges();
    setSpot(null);
  };
  return createPortal(
    // Pressing the toolbar must not clear the selection first, hence the mousedown default.
    <div
      className="nz-ask-selection"
      role="toolbar"
      aria-label="Selected text"
      style={{ left: spot.x, top: spot.top }}
      onMouseDown={(event) => event.preventDefault()}
    >
      {canAsk && (
        <>
          <button
            type="button"
            className="nz-ask-selection-button"
            onClick={() => {
              store.setQuote(clipQuote(spot.text));
              done();
            }}
          >
            <Icon name="agent" size={13} />
            <span>Ask Agent</span>
          </button>
          <span className="nz-ask-selection-line" aria-hidden="true" />
        </>
      )}
      <button
        type="button"
        className="nz-ask-selection-button"
        data-copy={spot.text}
        onClick={done}
      >
        <Icon name="copy" size={13} />
        <span>Copy</span>
      </button>
    </div>,
    document.body,
  );
}

// ---- The conversation

export function Conversation({
  inert = false,
}: {
  /** Behind the phone slide-over while it is open (AgentApp.tsx). */
  inert?: boolean;
}) {
  const store = useStore();
  const turns = useAgent((state) => state.chat.turns);
  const session = useAgent((state) => state.chat.session);
  const more = useAgent((state) => state.chat.more);
  const loadingMore = useAgent((state) => state.chat.loadingMore);
  const follow = useAgent((state) => state.follow);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const lastTop = useRef(0);
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const mine = session ? session.mine : true;
  const authorName = session && !session.mine ? session.author.name : null;

  const toBottom = useCallback((smooth = false) => {
    const element = scrollerRef.current;
    if (!element) return;
    element.scrollTo({ top: element.scrollHeight, behavior: smooth ? "smooth" : "auto" });
  }, []);

  useLayoutEffect(() => {
    if (following.current) toBottom();
  });

  // A new message or an opened session: follow again from the end.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `follow` is the signal to run again.
  useLayoutEffect(() => {
    following.current = true;
    store.setAway(false);
    toBottom();
  }, [follow, toBottom, store]);

  useEffect(() => {
    const content = contentRef.current;
    if (!content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      // With nothing left to scroll (a step folded, a wider window) there is no "latest" to
      // jump to: it follows again and "Jump to latest" goes.
      const element = scrollerRef.current;
      if (!following.current && element && element.scrollHeight <= element.clientHeight + 1) {
        following.current = true;
        store.setAway(false);
      }
      if (following.current) toBottom();
    });
    observer.observe(content);
    if (scrollerRef.current) observer.observe(scrollerRef.current);
    return () => observer.disconnect();
  }, [toBottom, store]);

  const setFollowing = (on: boolean) => {
    following.current = on;
    store.setAway(!on);
  };

  // The person starting to scroll up (when there is anywhere to go) stops following before the
  // scroll even lands, so the next text can't pull the view back down.
  useEffect(() => {
    if (!scroller) return;
    const up = () => {
      if (scroller.scrollTop <= 0) return;
      following.current = false;
      store.setAway(true);
    };
    let touchY: number | null = null;
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0) up();
    };
    const onTouchStart = (event: TouchEvent) => {
      touchY = event.touches[0]?.clientY ?? null;
    };
    const onTouchMove = (event: TouchEvent) => {
      const y = event.touches[0]?.clientY;
      if (y === undefined) return;
      // A finger moving down drags the chat up.
      if (touchY !== null && y > touchY + 2) up();
      touchY = y;
    };
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement;
      if (target.isContentEditable || target.matches("input, textarea, select")) return;
      if (UP_KEYS.has(event.key) || (event.key === " " && event.shiftKey)) up();
    };
    scroller.addEventListener("wheel", onWheel, { passive: true });
    scroller.addEventListener("touchstart", onTouchStart, { passive: true });
    scroller.addEventListener("touchmove", onTouchMove, { passive: true });
    scroller.addEventListener("keydown", onKey);
    return () => {
      scroller.removeEventListener("wheel", onWheel);
      scroller.removeEventListener("touchstart", onTouchStart);
      scroller.removeEventListener("touchmove", onTouchMove);
      scroller.removeEventListener("keydown", onKey);
    };
  }, [scroller, store]);

  const onScroll = () => {
    const element = scrollerRef.current;
    if (!element) return;
    const top = element.scrollTop;
    const up = top < lastTop.current - 0.5;
    lastTop.current = top;
    const distance = element.scrollHeight - top - element.clientHeight;
    // At the very end it follows (content that shrank moves the view up on its own); moving up
    // stops following; moving down to within 48px of the end follows again.
    if (distance <= 1) setFollowing(true);
    else if (up) setFollowing(false);
    else setFollowing(distance < 48);
  };

  return (
    <>
      <div
        className="nz-chat-scroll"
        inert={inert}
        ref={(node) => {
          scrollerRef.current = node;
          setScroller(node);
        }}
        onScroll={onScroll}
      >
        <div className="nz-thread" ref={contentRef}>
          {more && (
            <div className="nz-thread-more">
              <button
                type="button"
                className="nz-btn nz-btn--ghost"
                disabled={loadingMore}
                onClick={() => void store.loadEarlier()}
              >
                {loadingMore ? "Loading…" : "Show earlier messages"}
              </button>
            </div>
          )}
          {session && !session.mine && (
            <p className="nz-inline-note nz-thread-note">
              {session.author.name} shared this session with the workspace. Only they can send
              messages in it.
            </p>
          )}
          {session && !session.mine && session.hiddenNotice && (
            <p className="nz-inline-note nz-thread-note" data-hidden-notice="">
              {session.hiddenNotice}
            </p>
          )}
          {turns.map((turn, index) => (
            <Turn
              key={turn.id}
              turn={turn}
              isLast={index === turns.length - 1}
              mine={mine}
              authorName={authorName}
            />
          ))}
        </div>
      </div>
      {!inert && <AskAboutSelection scroller={scroller} />}
    </>
  );
}
