/** The bar that opens and closes the filters, and sums them up while closed. */
import { formatTotalLimit, lacksTotals } from "../../map/areaLimits";
import {
  MAX_RENT_UNCAPPED_GBP,
  type ReachabilitySummary,
} from "../../map/hexLayer";
import type { AppState } from "../../state/appState";
import {
  defaultMaxAccessMinsFor,
  formatReliabilityLabel,
  formatRentBedroomShortLabel,
  nameWays,
} from "../../worker/types";
import { classNames } from "../classNames";
import { hasLimits } from "../mapKey";
import { formatWays } from "./accessWays";
import { DEFAULTS, hasRoutingFailed } from "./words";

/** Return the workplace, which shortens first on phones, and the settings. */
function formatMobileSummary(state: AppState): [string, string] {
  // End with the dot, so that it goes too when there is no room for the name.
  const workplace = `${
    state.coupleMode ? "2 workplaces" : state.pinA.label.trim() || "Workplace"
  } \u00b7`;
  const horizon = formatReliabilityLabel(state.mode);
  // Keep this short and first, so that phones never cut it off.
  const changes = { 0: "Direct", 1: "\u22641 change", 2: "\u22642 changes" };
  const limit =
    state.maxChanges === null ? "" : `${changes[state.maxChanges]} \u00b7 `;
  const base = ` ${limit}${horizon} \u00b7 ${state.maxCutoffMins}m`;
  if (state.maxAccessMins !== defaultMaxAccessMinsFor(state.accessMode)) {
    const limit = `\u2264${state.maxAccessMins}m ${nameWays(state.accessMode)}`;
    return [workplace, `${base} \u00b7 ${limit}`];
  }
  if (state.accessMode !== DEFAULTS.accessMode) {
    return [workplace, `${base} \u00b7 ${formatWays(state.accessMode)}`];
  }
  return [workplace, base];
}

/** Say how many areas fit, or that the map is updating. */
function describeCount(state: AppState, reachableHexes: number): string {
  if (state.loading) return "Updating... \u00b7";
  return !hasRoutingFailed(state) && reachableHexes > 0
    ? `${reachableHexes.toLocaleString("en-GB")} areas \u00b7`
    : "";
}

export function ToggleBar({
  state,
  summary,
  onToggle,
}: {
  readonly state: AppState;
  readonly summary: ReachabilitySummary;
  readonly onToggle: () => void;
}) {
  const { mobileSheetExpanded: isExpanded, maxRentGbp } = state;
  // Only mid-sized windows keep an area selected behind open filters.
  const isBack = isExpanded && state.selectedHexId !== null;
  const [workplace, settings] = formatMobileSummary(state);
  const count = describeCount(state, summary.reachableHexes);
  const rent =
    maxRentGbp < MAX_RENT_UNCAPPED_GBP
      ? ` \u2264\u00a3${maxRentGbp.toLocaleString("en-GB")}`
      : "";
  const { maxTotal } = state.areaLimits;
  // A link can hold a total limit that the map's data can't apply.
  const total =
    maxTotal === undefined || lacksTotals(state.areaFigures)
      ? ""
      : ` ${formatTotalLimit(maxTotal)}`;
  return (
    <button
      type="button"
      className="control-panel__mobile-toggle"
      aria-expanded={isExpanded}
      aria-label={
        isBack ? "Back to details" : isExpanded ? "Collapse filters" : undefined
      }
      onClick={onToggle}
    >
      <span className="mobile-handle" aria-hidden="true" />
      <span className="mobile-toggle-row">
        <span className="mobile-toggle-copy">
          <span className="mobile-toggle-label">
            {isBack ? "Back to details" : "Filters"}
          </span>
          <span className="mobile-toggle-line">
            <span
              className={classNames(
                "mobile-toggle-count",
                state.loading && "is-loading",
              )}
              hidden={!count}
            >
              {count}
            </span>
            <span className="mobile-toggle-summary">
              <span>{workplace}</span>
              <span>{settings}</span>
            </span>
            {/* Show the home settings too where the bar has room for them. */}
            <span className="mobile-toggle-home">
              {`\u00a0\u00b7 ${formatRentBedroomShortLabel(state.rentBedrooms)}${rent}${total}`}
            </span>
          </span>
          {/* Explain missing areas while the limits that hide them are out of
              sight. */}
          <span className="pill mobile-toggle-limits">
            {hasLimits(state) && "Limits on"}
          </span>
        </span>
        <span className="mobile-toggle-chevron" aria-hidden="true">
          <svg
            viewBox="0 0 16 16"
            width="14"
            height="14"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M3.5 10L8 5.5L12.5 10" />
          </svg>
        </span>
      </span>
    </button>
  );
}
