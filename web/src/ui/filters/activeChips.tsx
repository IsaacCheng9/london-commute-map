/** Show active non-default filters as removable pills at the top of the sidebar. */
import { ASPECTS, ASPECT_KEYS, lacksAspect } from "../../map/areaAspects";
import {
  findLimitColumn,
  lacksTotals,
  MENU_LIMIT_KEYS,
  type MenuLimitKey,
} from "../../map/areaLimits";
import { MAX_RENT_UNCAPPED_GBP } from "../../map/hexLayer";
import type { AppState } from "../../state/appState";
import {
  defaultMaxAccessMinsFor,
  formatClockMins,
  formatReliabilityLabel,
  formatRentBedroomShortLabel,
  hasWay,
} from "../../worker/types";
import { formatParkingGbp } from "../parkingPrice";
import { formatWays } from "./accessWays";
import type { ControlPanelHandlers } from "./view";
import { DEFAULTS } from "./words";

export interface ActiveChip {
  readonly key: string;
  readonly label: string;
  readonly removeLabel: string;
  readonly onRemove: () => void;
}

const AREA_LIMIT_CHIP_LABELS: Readonly<
  Record<MenuLimitKey, (limit: number) => string>
> = {
  maxPrimary: (mins) => `Primary \u2264${mins}m`,
  maxSecondary: (mins) => `Secondary \u2264${mins}m`,
  maxPark: (mins) => `Park \u2264${mins}m`,
  maxNo2: (ugm3) => `NO\u2082 \u2264${ugm3}`,
};

/** Collect chips for every active non-default filter or ranking choice. */
export function collectActiveChips(
  state: AppState,
  handlers: ControlPanelHandlers,
): readonly ActiveChip[] {
  const chips: ActiveChip[] = [];

  if (state.coupleMode) {
    const name = state.pinB.label.trim() || "Workplace B";
    chips.push({
      key: "coupleMode",
      label: `2nd: ${name}`,
      removeLabel: `Remove second workplace (${name})`,
      onRemove: () => handlers.onRemoveWorkplace("B"),
    });
  }

  if ((state.pinA.officeWalkMins ?? 0) > 0 && handlers.onOfficeWalkChange) {
    const mins = state.pinA.officeWalkMins!;
    chips.push({
      key: "officeWalkA",
      label: state.coupleMode ? `+${mins}m walk (A)` : `+${mins}m office walk`,
      removeLabel: state.coupleMode
        ? `Remove station-to-office walk for ${state.pinA.label}`
        : "Remove station-to-office walk",
      onRemove: () => handlers.onOfficeWalkChange!("pinA", "0"),
    });
  }

  if (
    state.coupleMode &&
    (state.pinB.officeWalkMins ?? 0) > 0 &&
    handlers.onOfficeWalkChange
  ) {
    const mins = state.pinB.officeWalkMins!;
    chips.push({
      key: "officeWalkB",
      label: `+${mins}m walk (B)`,
      removeLabel: `Remove station-to-office walk for ${state.pinB.label}`,
      onRemove: () => handlers.onOfficeWalkChange!("pinB", "0"),
    });
  }

  if (state.trip !== DEFAULTS.trip) {
    chips.push({
      key: "trip",
      label: "Evening home",
      removeLabel: "Reset trip direction to To work",
      onRemove: () => handlers.onTripChange(DEFAULTS.trip),
    });
  }

  if (
    state.trip === "morning" &&
    state.morningArriveMins !== DEFAULTS.morningArriveMins
  ) {
    const time = formatClockMins(state.morningArriveMins);
    chips.push({
      key: "morningArriveMins",
      label: `Arrive ${time}`,
      removeLabel: `Reset arrival time from ${time}`,
      onRemove: () =>
        handlers.onMorningArriveChange(DEFAULTS.morningArriveMins),
    });
  } else if (
    state.trip === "evening" &&
    state.eveningDepartMins !== DEFAULTS.eveningDepartMins
  ) {
    const time = formatClockMins(state.eveningDepartMins);
    chips.push({
      key: "eveningDepartMins",
      label: `Leave ${time}`,
      removeLabel: `Reset departure time from ${time}`,
      onRemove: () =>
        handlers.onEveningDepartChange(DEFAULTS.eveningDepartMins),
    });
  }

  if (state.mode !== DEFAULTS.mode) {
    const modeLabel = formatReliabilityLabel(state.mode);
    chips.push({
      key: "mode",
      label: modeLabel,
      removeLabel: `Reset day kind from ${modeLabel}`,
      onRemove: () => handlers.onModeChange(DEFAULTS.mode),
    });
  }

  if (state.maxCutoffMins !== DEFAULTS.maxCutoffMins) {
    chips.push({
      key: "maxCutoffMins",
      label: `\u2264${state.maxCutoffMins} min`,
      removeLabel: `Reset max commute from ${state.maxCutoffMins} min`,
      onRemove: () => handlers.onCutoffChange(DEFAULTS.maxCutoffMins),
    });
  }

  if (state.rentBedrooms !== DEFAULTS.rentBedrooms) {
    const bandLabel =
      state.rentBedrooms === "all"
        ? "All sizes"
        : formatRentBedroomShortLabel(state.rentBedrooms);
    chips.push({
      key: "rentBedrooms",
      label: bandLabel,
      removeLabel: `Reset property size from ${bandLabel}`,
      onRemove: () => handlers.onRentBedroomsChange(DEFAULTS.rentBedrooms),
    });
  }

  const isUnavailable = lacksTotals(state.areaFigures);
  const isTotal = state.isTotalBudget && !isUnavailable;
  const { maxTotal, ...otherLimits } = state.areaLimits;
  const hasRentLimit = state.maxRentGbp < MAX_RENT_UNCAPPED_GBP;

  if (hasRentLimit) {
    const gbp = state.maxRentGbp.toLocaleString("en-GB");
    chips.push({
      key: "maxRentGbp",
      label: `\u2264\u00a3${gbp}`,
      removeLabel: `Remove max rent limit (\u00a3${gbp}/mo)`,
      onRemove: () => handlers.onMaxRentChange(MAX_RENT_UNCAPPED_GBP),
    });
  }

  if (isTotal && maxTotal !== undefined && maxTotal < MAX_RENT_UNCAPPED_GBP) {
    const gbp = maxTotal.toLocaleString("en-GB");
    chips.push({
      key: "maxTotal",
      label: `\u2264\u00a3${gbp} total`,
      removeLabel: `Remove max total limit (\u00a3${gbp}/mo)`,
      onRemove: () => handlers.onAreaLimitsChange?.(otherLimits),
    });
  }

  if (isTotal) {
    chips.push({
      key: "isTotalBudget",
      label: "Incl. tax & travel",
      removeLabel: "Stop including council tax and travel in budget",
      onRemove: () =>
        handlers.onBudgetChange?.({
          isTotalBudget: false,
          areaLimits: otherLimits,
          maxRentGbp: hasRentLimit
            ? state.maxRentGbp
            : (maxTotal ?? MAX_RENT_UNCAPPED_GBP),
        }),
    });
  }

  if (state.maxChanges !== DEFAULTS.maxChanges && state.maxChanges !== null) {
    const label =
      state.maxChanges === 0
        ? "Direct only"
        : `\u2264${state.maxChanges} ${state.maxChanges === 1 ? "change" : "changes"}`;
    chips.push({
      key: "maxChanges",
      label,
      removeLabel: `Remove ${label.toLowerCase()} limit`,
      onRemove: () => handlers.onMaxChangesChange?.(DEFAULTS.maxChanges),
    });
  }

  if (state.hasBuses && state.includeBuses !== DEFAULTS.includeBuses) {
    chips.push({
      key: "includeBuses",
      label: "No buses",
      removeLabel: "Include buses again",
      onRemove: () => handlers.onToggleIncludeBuses(DEFAULTS.includeBuses),
    });
  }

  if (
    state.hasHighSpeed &&
    state.includeHighSpeed !== DEFAULTS.includeHighSpeed
  ) {
    chips.push({
      key: "includeHighSpeed",
      label: "No high-speed",
      removeLabel: "Include high-speed trains again",
      onRemove: () =>
        handlers.onToggleIncludeHighSpeed?.(DEFAULTS.includeHighSpeed),
    });
  }

  if (state.showTransitLines !== DEFAULTS.showTransitLines) {
    chips.push({
      key: "showTransitLines",
      label: "Train & tube lines",
      removeLabel: "Hide train and tube lines",
      onRemove: () => handlers.onToggleTransitLines(DEFAULTS.showTransitLines),
    });
  }

  if (state.accessMode !== DEFAULTS.accessMode) {
    const ways = formatWays(state.accessMode);
    chips.push({
      key: "accessMode",
      label: ways,
      removeLabel: `Reset station access from ${ways}`,
      onRemove: () => handlers.onAccessModeChange(DEFAULTS.accessMode),
    });
  }

  const defaultAccessMins = defaultMaxAccessMinsFor(state.accessMode);
  if (state.maxAccessMins !== defaultAccessMins) {
    chips.push({
      key: "maxAccessMins",
      label: `\u2264${state.maxAccessMins}m to station`,
      removeLabel: `Reset max time to station from ${state.maxAccessMins} min`,
      onRemove: () => handlers.onMaxAccessMinsChange(defaultAccessMins),
    });
  }

  if (state.walkSpeed !== DEFAULTS.walkSpeed && handlers.onWalkSpeedChange) {
    const speedLabel = `${state.walkSpeed[0]!.toUpperCase()}${state.walkSpeed.slice(1)} walk`;
    chips.push({
      key: "walkSpeed",
      label: speedLabel,
      removeLabel: `Reset walking speed from ${state.walkSpeed}`,
      onRemove: () => handlers.onWalkSpeedChange!(DEFAULTS.walkSpeed),
    });
  }

  if (
    hasWay(state.accessMode, "drive") &&
    state.parkingGbp !== DEFAULTS.parkingGbp &&
    handlers.onParkingChange
  ) {
    const price = formatParkingGbp(state.parkingGbp);
    chips.push({
      key: "parkingGbp",
      label: `\u00a3${price}/day parking`,
      removeLabel: `Reset station parking from \u00a3${price} a day`,
      onRemove: () => handlers.onParkingChange!(DEFAULTS.parkingGbp),
    });
  }

  for (const key of MENU_LIMIT_KEYS) {
    const limit = state.areaLimits[key];
    if (limit === undefined) continue;
    const isMissing =
      state.areaFigures === null ||
      (state.areaFigures !== undefined &&
        !findLimitColumn(state.areaFigures, key, state.schoolKey));
    if (isMissing) continue;
    const label = AREA_LIMIT_CHIP_LABELS[key](limit);
    chips.push({
      key: `areaLimit:${key}`,
      label,
      removeLabel: `Remove ${label} limit`,
      onRemove: () => {
        const { [key]: _, ...rest } = state.areaLimits;
        handlers.onAreaLimitsChange?.(rest);
      },
    });
  }

  for (const key of ASPECT_KEYS) {
    if (
      !state.whatMatters.includes(key) ||
      lacksAspect(state.areaFigures, key, state.schoolKey)
    ) {
      continue;
    }
    const aspectLabel = ASPECTS[key].label;
    chips.push({
      key: `whatMatters:${key}`,
      label: aspectLabel,
      removeLabel: `Remove ${aspectLabel} from What matters`,
      onRemove: () =>
        handlers.onWhatMattersChange?.(
          state.whatMatters.filter((item) => item !== key),
        ),
    });
  }

  return chips;
}

export function ActiveChips({
  state,
  handlers,
}: {
  readonly state: AppState;
  readonly handlers: ControlPanelHandlers;
}) {
  const chips = collectActiveChips(state, handlers);
  if (chips.length === 0) return null;

  function restoreFocus(
    button: HTMLButtonElement,
    host: Element | null,
    index: number | null,
  ): void {
    if (button.isConnected) return;
    if (index !== null && host) {
      const remaining = [
        ...host.querySelectorAll<HTMLButtonElement>(
          ".active-chips .active-chip",
        ),
      ];
      if (remaining.length > 0) {
        remaining[Math.min(index, remaining.length - 1)]!.focus();
        return;
      }
    }
    if (!window.matchMedia("(pointer: coarse)").matches) {
      host?.querySelector<HTMLElement>(".work-field input")?.focus();
    }
  }

  function runWithFocusRecovery(
    button: HTMLButtonElement,
    index: number | null,
    action: () => void,
  ): void {
    const wasFocused = document.activeElement === button;
    const host =
      button.closest(".control-panel__body") ??
      button.parentElement?.parentElement ??
      null;

    action();

    // Keep keyboard focus inside the panel once the activated button unmounts.
    if (!wasFocused) return;
    if (!button.isConnected) {
      restoreFocus(button, host, index);
    } else {
      queueMicrotask(() => {
        if (!button.isConnected && document.activeElement === document.body) {
          restoreFocus(button, host, index);
        }
      });
    }
  }

  return (
    <div className="active-chips" role="region" aria-label="Active filters">
      {chips.map(({ key, label, removeLabel, onRemove }, index) => (
        <button
          key={key}
          type="button"
          className="active-chip"
          aria-label={removeLabel}
          onClick={({ currentTarget }) =>
            runWithFocusRecovery(currentTarget, index, onRemove)
          }
        >
          <span className="active-chip__label">{label}</span>
          <span className="active-chip__remove" aria-hidden="true">
            {"\u00d7"}
          </span>
        </button>
      ))}
      {chips.length > 1 && (
        <button
          type="button"
          className="active-chips__reset"
          aria-label="Reset all filters"
          onClick={({ currentTarget }) =>
            runWithFocusRecovery(currentTarget, null, handlers.onResetFilters)
          }
        >
          Reset all
        </button>
      )}
    </div>
  );
}
