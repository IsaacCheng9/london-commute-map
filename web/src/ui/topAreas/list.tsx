/** List areas in order, each a button that opens it. */
import { Fragment, useLayoutEffect, useRef, useState } from "react";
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

/** Two names longer than this together don't fit on a row. */
const MAX_NAMES_LENGTH = 18;
const LIST = new Intl.ListFormat("en-GB");

/** Name every other station in a place, and say whose figures it shows. */
export const describeNearby = (name: string, nearby: readonly string[]) =>
  `${LIST.format(nearby)} ${nearby.length > 1 ? "are" : "is"} nearby. The time and costs here are for ${name}.`;

/** Name a place's first other station or two, and count the rest. */
export function NearbyNames({ nearby }: { readonly nearby: readonly string[] }) {
  const [first, second] = nearby;
  const both = `${first}, ${second}`;
  const shown = second && both.length <= MAX_NAMES_LENGTH ? both : first;
  const more = nearby.length - (shown === both ? 2 : 1);
  return (
    <>
      <span className="shortlist-nearby__names">also {shown}</span>
      {more > 0 && ` +${more}`}
    </>
  );
}

/**
 * Name the other stations in a row's place, with a button to see them all. A
 * hover would hide them from a finger, and cover the next row.
 */
function Nearby({
  name,
  nearby,
}: {
  readonly name: string;
  readonly nearby: readonly string[];
}) {
  const [isOpen, setIsOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className="shortlist-nearby"
        aria-expanded={isOpen}
        onClick={() => setIsOpen(!isOpen)}
      >
        <NearbyNames nearby={nearby} />
      </button>
      {isOpen && (
        <p className="shortlist-nearby__all">
          {describeNearby(name, nearby)}
        </p>
      )}
    </>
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
        aria-current={isSelected || undefined}
        onClick={onPick}
      >
        <span className="shortlist-row__rank">{rank}</span>
        <span className="shortlist-row__main">
          <span className="shortlist-row__station">
            {row.name}
            {row.near && <> <small>{`near ${row.near}`}</small></>}
          </span>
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
        {row.note && <FactText fact={row.note} />}
      </button>
      {row.nearby?.[0] && <Nearby name={row.near ?? row.name} nearby={row.nearby} />}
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
