/** Choose how to rank areas, what counts the most and how much crime is OK. */
import { NO_TOTALS_TITLE } from "../../map/areaLimits";
import { MAX_CRIME_FILTER_OPTIONS } from "../../map/hexLayer";
import { Choice } from "../choice";
import { classNames } from "../classNames";
import { Explain } from "../explain";
import { notes } from "../figureInfo";
import "./tuneBar.css";
import type { ShortlistPanelViewState } from "./panel";
import {
  SORT_CHOICES,
  SORT_LABELS,
  type ShortlistSortBy,
} from "./ranking";
import { describeTuning } from "./words";
import {
  SHORTLIST_WEIGHT_PRESETS,
  getShortlistWeightPresetId,
  resolveEffectiveShortlistWeights,
  type ShortlistWeights,
} from "./weights";

export function SortChoices({
  view,
  onChange,
}: {
  readonly view: ShortlistPanelViewState;
  readonly onChange: (sortBy: ShortlistSortBy) => void;
}) {
  return (
    <div
      className="shortlist-sort"
      role="group"
      aria-label="Sort top areas by"
    >
      {SORT_CHOICES.map((sortBy) => {
        const lacksData = sortBy === "total" && view.totalsUnavailable;
        return (
          <Choice
            key={sortBy}
            className="shortlist-sort__btn"
            data-shortlist-sort={sortBy}
            isChosen={sortBy === view.sortBy}
            disabled={lacksData}
            title={lacksData ? NO_TOTALS_TITLE : undefined}
            onClick={() => onChange(sortBy)}
          >
            {SORT_LABELS[sortBy]}
          </Choice>
        );
      })}
    </div>
  );
}

const WEIGHT_LABELS = [
  ["commute", "Commute"],
  ["rent", "Rent"],
  ["crime", "Crime"],
] as const;

/** Open the settings below, say which are in use, and name the costs. */
export function Caption({
  view,
  hasCosts,
  isTuning,
  onToggleTuning,
}: {
  readonly view: ShortlistPanelViewState;
  /** Whether rows of costs follow this. */
  readonly hasCosts: boolean;
  readonly isTuning: boolean;
  readonly onToggleTuning: () => void;
}) {
  return (
    <div className="shortlist-caption">
      <button
        type="button"
        className={classNames(
          "shortlist-weights__tune",
          isTuning && "is-active",
        )}
        aria-expanded={isTuning}
        aria-controls="shortlist-tuning"
        // Only the best match has weights, and some data has no crime.
        hidden={view.sortBy !== "best" && !view.hasCrime}
        onClick={onToggleTuning}
      >
        Tune
      </button>
      <span>{describeTuning(view)}</span>
      {hasCosts && (
        <span className="shortlist-caption__cost">
          {view.totalsUnavailable ? "Rent a month" : "Total a month"}
        </span>
      )}
    </div>
  );
}

/** Weigh commute, rent and crime against each other, for the best match. */
export function WeightChoices({
  view,
  onChange,
}: {
  readonly view: ShortlistPanelViewState;
  readonly onChange: (weights: ShortlistWeights) => void;
}) {
  const { hasCrime, weights } = view;
  const chosen = getShortlistWeightPresetId(weights);
  const shares = resolveEffectiveShortlistWeights(weights, hasCrime);
  const activeSegments = WEIGHT_LABELS.filter(
    ([key]) => (key !== "crime" || hasCrime) && shares[key] > 0,
  );
  return (
    <div className="shortlist-weights" hidden={view.sortBy !== "best"}>
      <div className="shortlist-weights__bar">
        <div
          className="shortlist-weights__presets"
          role="group"
          aria-label="Best match weight presets"
        >
          {SHORTLIST_WEIGHT_PRESETS.map((preset) => {
            const lacksData = preset.id === "safety" && !hasCrime;
            return (
              <Choice
                key={preset.id}
                className="shortlist-weights__preset"
                data-weight-preset={preset.id}
                isChosen={!lacksData && preset.id === chosen}
                hidden={lacksData}
                disabled={lacksData}
                onClick={() => onChange(preset.weights)}
              >
                {preset.label}
              </Choice>
            );
          })}
        </div>
      </div>
      <div className="shortlist-weights__sliders">
        {activeSegments.length > 0 && (
          <div className="shortlist-weights__share-bar" aria-hidden="true">
            {activeSegments.map(([key]) => (
              <span
                key={key}
                className={`shortlist-weights__share-segment shortlist-weights__share-segment--${key}`}
                data-weight-segment={key}
                style={{ flexGrow: shares[key] }}
              />
            ))}
          </div>
        )}
        {WEIGHT_LABELS.map(([key, label]) => (
          <div
            key={key}
            className="shortlist-weight-row"
            data-weight-key={key}
            hidden={key === "crime" && !hasCrime}
          >
            <label
              className="shortlist-weight-row__label"
              htmlFor={`shortlist-weight-${key}`}
            >
              {label}
            </label>
            <input
              id={`shortlist-weight-${key}`}
              type="range"
              min="0"
              max="100"
              step="5"
              className="shortlist-weight-row__slider"
              data-weight-slider={key}
              aria-label={`${label} weight`}
              value={weights[key]}
              onChange={({ currentTarget }) =>
                onChange({ ...weights, [key]: Number(currentTarget.value) })
              }
            />
            <span className="shortlist-weight-row__value">
              {`${Math.round(shares[key] * 100)}%`}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function CrimeChoices({
  view,
  onChange,
}: {
  readonly view: ShortlistPanelViewState;
  readonly onChange: (maxCrimePer1k: number | null) => void;
}) {
  return (
    <div className="shortlist-crime-filter" hidden={!view.hasCrime}>
      <span className="shortlist-crime-filter__label">
        Max crime
        <Explain name="Max crime" note={notes.crime} />
      </span>
      <div
        className="shortlist-crime-filter__group"
        role="group"
        aria-label="Max residential crime rate per 1,000 residents"
      >
        {[null, ...MAX_CRIME_FILTER_OPTIONS].map((cap) => (
          <Choice
            key={cap}
            className="shortlist-crime-filter__btn"
            data-max-crime={cap ?? "any"}
            isChosen={cap === view.maxCrimePer1k}
            onClick={() => onChange(cap)}
          >
            {cap === null ? "Any" : `\u2264${cap}`}
          </Choice>
        ))}
      </div>
    </div>
  );
}
