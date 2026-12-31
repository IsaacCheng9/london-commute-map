/** Choose how to rank areas, what counts the most and how much crime is OK. */
import type { ComponentProps } from "react";
import { NO_TOTALS_TITLE } from "../../map/areaLimits";
import { MAX_CRIME_FILTER_OPTIONS } from "../../map/hexLayer";
import { classNames } from "../classNames";
import { Explain } from "../explain";
import { notes } from "../figureInfo";
import type { ShortlistPanelViewState } from "./panel";
import {
  SORT_CHOICES,
  SORT_LABELS,
  type ShortlistSortBy,
} from "./ranking";
import {
  SHORTLIST_WEIGHT_PRESETS,
  getShortlistWeightPresetId,
  resolveEffectiveShortlistWeights,
  type ShortlistWeights,
} from "./weights";

/** One of a few choices, which stays pressed while it is the chosen one. */
function Choice({
  className,
  isChosen,
  ...button
}: ComponentProps<"button"> & { readonly isChosen: boolean }) {
  return (
    <button
      type="button"
      className={classNames(className, isChosen && "is-active")}
      aria-pressed={isChosen}
      {...button}
    />
  );
}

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

/** Weigh commute, rent and crime against each other, for the best match. */
export function WeightChoices({
  view,
  isTuning,
  onToggleTuning,
  onChange,
}: {
  readonly view: ShortlistPanelViewState;
  /** Whether the sliders show, under the ready-made choices. */
  readonly isTuning: boolean;
  readonly onToggleTuning: () => void;
  readonly onChange: (weights: ShortlistWeights) => void;
}) {
  const { hasCrime, weights } = view;
  const chosen = getShortlistWeightPresetId(weights);
  const shares = resolveEffectiveShortlistWeights(weights, hasCrime);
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
        <button
          type="button"
          className={classNames(
            "shortlist-weights__tune",
            isTuning && "is-active",
            chosen === null && "is-custom",
          )}
          aria-expanded={isTuning}
          aria-controls="shortlist-weights-sliders"
          onClick={onToggleTuning}
        >
          Tune
        </button>
      </div>
      <div
        id="shortlist-weights-sliders"
        className="shortlist-weights__sliders"
        hidden={!isTuning}
      >
        {WEIGHT_LABELS.map(([key, label]) => (
          <div
            key={key}
            className="shortlist-weight-row"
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
