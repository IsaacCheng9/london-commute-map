/** The panel's title, buttons and warnings, which stay above its settings. */
import type { AppState } from "../../state/appState";
import { readLastSearch } from "../../state/lastSearch";
import { classNames } from "../classNames";
import { formatDefaultSavedSearchName } from "../savedSearches";
import { ShareButton, useShare } from "../shareButton";
import { hasNonDefaultState } from "./changed";
import { SavedButton, SavedSearches, type SavedMenu } from "./savedMenu";
import type { ControlPanelHandlers } from "./view";
import { hasRoutingFailed } from "./words";

function Actions({ state, handlers, menu }: HeaderProps) {
  const sharing = useShare(handlers.onShare);
  const canReset =
    hasNonDefaultState(state) ||
    state.drivesFailed ||
    readLastSearch() !== null;
  return (
    <div className="header-actions">
      <SavedButton menu={menu} />
      <ShareButton sharing={sharing} />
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
    </div>
  );
}

/** Say when the map is updating or can't. */
function Pills({ state }: Pick<HeaderProps, "state">) {
  const status = state.loading
    ? "Updating..."
    : hasRoutingFailed(state)
      ? "Routing failed"
      : "";
  return (
    <div className="status-pills" hidden={!status}>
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
          Door-to-door commute times, including bad days
        </p>
        <Pills state={state} />
      </div>
      <div className="routing-error" role="alert" hidden={!error}>
        {error}
      </div>
      <SavedSearches
        menu={menu}
        defaultName={formatDefaultSavedSearchName(state)}
        isExample={state.loadFailure !== undefined}
      />
    </>
  );
}
