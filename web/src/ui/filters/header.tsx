/** The panel's title, buttons and warnings, which stay above its settings. */
import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { AppState } from "../../state/appState";
import { classNames } from "../classNames";
import { formatDefaultSavedSearchName } from "../savedSearches";
import { hasNonDefaultState } from "./changed";
import { SavedButton, SavedSearches, type SavedMenu } from "./savedMenu";
import type { ControlPanelHandlers } from "./view";
import { hasRoutingFailed } from "./words";

const SHARE_WORDS = {
  idle: ["Share link", ""],
  copied: ["Link copied", "Link copied to clipboard."],
  error: ["Copy failed", "Could not copy link to clipboard."],
} as const;

/** Copy a link, and say for two seconds whether that worked. */
function useShareLink(onShareLink: ControlPanelHandlers["onShareLink"]) {
  const [result, setResult] = useState<keyof typeof SHARE_WORDS>("idle");
  // Ignore a late answer to anything but the last press.
  const press = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  async function share(): Promise<void> {
    clearTimeout(timer.current);
    const thisPress = ++press.current;
    let copied = false;
    try {
      copied = await onShareLink();
    } catch {
      // Say so below, as for any other failure.
    }
    if (thisPress !== press.current) return;
    flushSync(() => setResult(copied ? "copied" : "error"));
    timer.current = setTimeout(() => flushSync(() => setResult("idle")), 2000);
  }
  return { result, share };
}

function Actions({ state, handlers, menu }: HeaderProps) {
  const { result, share } = useShareLink(handlers.onShareLink);
  const [label, status] = SHARE_WORDS[result];
  const canReset = hasNonDefaultState(state) || state.drivesFailed;
  return (
    <div className="header-actions">
      <SavedButton menu={menu} />
      <button
        type="button"
        className={classNames(
          "header-action-btn header-action-btn--share",
          result !== "idle" && `is-${result}`,
        )}
        title="Copy link to current view"
        onClick={() => void share()}
      >
        {label}
      </button>
      <button
        type="button"
        className="header-action-btn header-action-btn--reset"
        disabled={!canReset}
        title={
          canReset
            ? "Reset filters, workplaces, and selection to defaults"
            : "All filters are at defaults"
        }
        onClick={handlers.onReset}
      >
        Reset
      </button>
      <button
        type="button"
        className="header-action-btn header-action-btn--close"
        aria-label="Close filters"
        onClick={() => {
          if (state.mobileSheetExpanded) handlers.onToggleMobileSheet();
        }}
      >
        {"\u00d7"}
      </button>
      <span className="sr-only" role="status" aria-live="polite">
        {status}
      </span>
    </div>
  );
}

/** Mark the demo's data, and say when the map is updating or can't. */
function Pills({ state }: Pick<HeaderProps, "state">) {
  const isDemo = state.engineSource === "demo";
  const status = state.loading
    ? "Updating..."
    : hasRoutingFailed(state)
      ? "Routing failed"
      : "";
  return (
    <div className="status-pills" hidden={!isDemo && !status}>
      <span className="pill pill--demo" hidden={!isDemo}>
        {isDemo && "Demo mode"}
      </span>
      <span
        className={classNames(
          "pill pill--status",
          status && !state.loading && "pill--error",
        )}
        hidden={!status}
      >
        {status}
      </span>
    </div>
  );
}

interface HeaderProps {
  readonly state: AppState;
  readonly handlers: ControlPanelHandlers;
  readonly menu: SavedMenu;
}

export function Header(props: HeaderProps) {
  const { state, menu } = props;
  // Show this at every width, as More options and the filters may be closed.
  const error =
    state.routingError ??
    (state.drivesFailed
      ? "Drive times didn't load. To try again, tick Drive in More options, under Getting to the station."
      : "");
  return (
    <>
      <div className="header-title-row">
        <h1 className="control-panel__title">London Commute Map</h1>
        <h2 className="control-panel__mobile-title">Filters</h2>
        <Actions {...props} />
      </div>
      <div className="header-meta-row">
        <p className="control-panel__subtitle">
          {state.engineSource === "demo"
            ? "Demo reliability, housing and crime figures are illustrative."
            : "Door-to-door commute times, including bad days"}
        </p>
        <Pills state={state} />
      </div>
      <div className="routing-error" role="alert" hidden={!error}>
        {error}
      </div>
      <SavedSearches
        menu={menu}
        defaultName={formatDefaultSavedSearchName(state)}
      />
    </>
  );
}
