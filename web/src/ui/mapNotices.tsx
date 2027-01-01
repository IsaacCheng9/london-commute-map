/** Show the notices over the map, and open one of their boxes at a time. */
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { CoverageBadge, type CoverageGap } from "./coverageBadge";
import type { TflStatusSnapshot } from "./tflStatus";
import { TflStatusControl } from "./tflStatusControl";

const REFRESH_COOLDOWN_MS = 30_000;

/** Something the map lacks or makes up, and often a button to fix it. */
export interface MapNotice {
  readonly text: string;
  readonly action?: string;
  readonly onAction?: () => void;
}

export interface MapNoticesView {
  readonly notices: readonly MapNotice[];
  /** What to read out once, even where the words show somewhere else. */
  readonly news: readonly string[];
  /** What the map lacks, or null to leave that notice out. */
  readonly gap: CoverageGap | null;
  readonly status: TflStatusSnapshot | null;
  readonly isStatusHidden: boolean;
}

export interface MapNoticesHandlers {
  /** Make room for a box that has just opened. */
  readonly onOpen: () => void;
  readonly onRefresh: () => void;
  /** Say that this is the last search if set, and offer a new one. */
  readonly onStartAgain?: () => void;
}

export function createMapNotices(
  root: HTMLElement,
  { onOpen, onRefresh, onStartAgain }: MapNoticesHandlers,
) {
  const react = createRoot(root);
  let view: MapNoticesView = {
    notices: [],
    news: [],
    gap: null,
    status: null,
    isStatusHidden: true,
  };
  /** The class of the notice whose box is open. */
  let openNotice: "coverage-badge" | "tfl-status" | null = null;
  let isGapDismissed = false;
  let isLastSearchShown = onStartAgain !== undefined;
  let isLoading = false;
  let cooldown: ReturnType<typeof setTimeout> | undefined;
  let isDisposed = false;

  /** Finish before returning, as the app may then move the focus. */
  function draw(): void {
    if (isDisposed) return;
    const gap = isGapDismissed ? null : view.gap;
    const isStatusHidden = view.isStatusHidden || !view.status;
    // A notice that comes back later starts with its box closed.
    if (openNotice === "coverage-badge" ? !gap : isStatusHidden) {
      openNotice = null;
    }
    flushSync(() =>
      react.render(
        <>
          <div className="sr-only" aria-live="polite">
            {view.news.map((text) => (
              <p key={text}>{text}</p>
            ))}
          </div>
          {view.notices.map(({ text, action, onAction }) => (
            <div key={text} className="map-notice">
              {text}
              {action && (
                <button type="button" onClick={onAction}>
                  {action}
                </button>
              )}
            </div>
          ))}
          {isLastSearchShown && (
            <div className="last-search" role="status">
              Your last search
              <button
                type="button"
                className="home-link"
                onClick={onStartAgain}
              >
                Start again
              </button>
              <button
                type="button"
                className="last-search__close"
                aria-label="Dismiss"
              >
                {"\u00d7"}
              </button>
            </div>
          )}
          <CoverageBadge
            gap={gap}
            isOpen={openNotice === "coverage-badge"}
            onToggle={() => toggle("coverage-badge")}
            onDismiss={() => {
              isGapDismissed = true;
              draw();
            }}
          />
          <TflStatusControl
            status={view.status}
            isHidden={isStatusHidden}
            isOpen={openNotice === "tfl-status"}
            isLoading={isLoading}
            isCoolingDown={cooldown !== undefined}
            onToggle={() => toggle("tfl-status")}
            onRefresh={onRefresh}
          />
        </>,
      ),
    );
  }

  function toggle(notice: NonNullable<typeof openNotice>): void {
    if (openNotice === notice) return close();
    openNotice = notice;
    draw();
    onOpen();
  }

  function close(): void {
    if (!openNotice) return;
    openNotice = null;
    draw();
  }

  const isInside = (target: EventTarget | null): boolean =>
    target instanceof Element && target.closest(`.${openNotice}`) !== null;

  function onClick({ target }: MouseEvent): void {
    if (!isInside(target)) close();
    // Any press, its own buttons included, means that someone has read it.
    if (isLastSearchShown) {
      isLastSearchShown = false;
      draw();
    }
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (!openNotice || event.key !== "Escape") return;
    const focused = document.activeElement;
    const restoresFocus =
      isInside(focused) ||
      (openNotice === "tfl-status" && focused === document.body);
    const button = root.querySelector<HTMLElement>(`.${openNotice}__toggle`)!;
    close();
    if (restoresFocus) button.focus();
    // Leave the panels behind open.
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  document.addEventListener("click", onClick);
  document.addEventListener("keydown", onKeyDown);
  draw();

  return {
    close,
    update(newView: MapNoticesView): void {
      view = newView;
      draw();
    },
    /** Keep Refresh off for a while after a load, to not flood TfL. */
    setLoading(loading: boolean): void {
      if (isLoading && !loading) {
        clearTimeout(cooldown);
        cooldown = setTimeout(() => {
          cooldown = undefined;
          draw();
        }, REFRESH_COOLDOWN_MS);
      }
      isLoading = loading;
      draw();
    },
    dispose(): void {
      isDisposed = true;
      clearTimeout(cooldown);
      document.removeEventListener("click", onClick);
      document.removeEventListener("keydown", onKeyDown);
      react.unmount();
    },
  };
}
