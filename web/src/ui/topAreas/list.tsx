/** List areas in order, each a button that opens it. */
import { Fragment, useLayoutEffect, useRef } from "react";
import { classNames } from "../classNames";
import { LooserLimits } from "../looserLimits";
import { describeArea, type AreaRow, type Fact } from "./areaRows";
import type { ShortlistPanelHandlers, ShortlistPanelViewState } from "./panel";
import type { ShortlistArea } from "./ranking";
import { explainEmpty } from "./words";

function FactText({ fact }: { readonly fact: Fact }) {
  return (
    <span
      className={classNames(
        `shortlist-row__${fact.id}`,
        fact.isPrimary && "is-primary",
        fact.isMissing && "is-missing",
      )}
    >
      {fact.text}
    </span>
  );
}

/** A numbered row, for the list and for the chart's best deals. */
export function Row({
  rank,
  row,
  isSelected = false,
  onPick,
}: {
  readonly rank: number;
  readonly row: AreaRow;
  readonly isSelected?: boolean;
  readonly onPick: () => void;
}) {
  const facts = row.facts.filter((fact) => fact !== false);
  const costs = row.costs.filter((fact) => fact !== false);
  return (
    <li className="shortlist-item">
      <button
        type="button"
        className={classNames("shortlist-row", isSelected && "is-selected")}
        onClick={onPick}
      >
        <span className="shortlist-row__rank">{rank}</span>
        <span className="shortlist-row__main">
          <span className="shortlist-row__station">{row.name}</span>
          <span className="shortlist-row__meta">
            {facts.map((fact, index) => (
              <Fragment key={fact.id}>
                {index > 0 && <span>{" \u00b7 "}</span>}
                <FactText fact={fact} />
              </Fragment>
            ))}
          </span>
        </span>
        <span className="shortlist-row__cost">
          {costs.map((fact) => (
            <FactText key={fact.id} fact={fact} />
          ))}
        </span>
      </button>
    </li>
  );
}

export function AreaList({
  view,
  areas,
  onPick,
  onLoosen,
}: {
  readonly view: ShortlistPanelViewState;
  readonly areas: readonly ShortlistArea[];
  readonly onPick: (area: ShortlistArea) => void;
  readonly onLoosen: ShortlistPanelHandlers["onLoosen"];
}) {
  const isEmpty = areas.length === 0;
  const listRef = useRef<HTMLOListElement>(null);
  const emptyRef = useRef<HTMLDivElement>(null);
  const hasLoosened = useRef(false);
  // Move on from the message once it goes, unless the reader already has.
  useLayoutEffect(() => {
    if (isEmpty || !hasLoosened.current) return;
    hasLoosened.current = false;
    const { activeElement, body } = document;
    if (activeElement === body || activeElement === emptyRef.current) {
      listRef.current!.querySelector("button")!.focus();
    }
  }, [isEmpty]);
  return (
    <>
      <ol ref={listRef} className="shortlist-list" hidden={isEmpty}>
        {areas.map((area, index) => (
          <Row
            key={area.stationId}
            rank={index + 1}
            row={describeArea(area, view)}
            isSelected={area.hexId === view.selectedHexId}
            onPick={() => onPick(area)}
          />
        ))}
      </ol>
      <div
        ref={emptyRef}
        className="shortlist-empty"
        hidden={!isEmpty}
        tabIndex={-1}
      >
        {isEmpty && <p>{explainEmpty(view)}</p>}
        {isEmpty && view.looser && (
          <LooserLimits
            looser={view.looser}
            onLoosen={(settings) => {
              // Hold the focus here if the engine has to find the areas.
              emptyRef.current!.focus();
              hasLoosened.current = true;
              onLoosen(settings);
            }}
          />
        )}
      </div>
    </>
  );
}
