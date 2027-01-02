/** Links to homes to rent in an area, saved flats there, and setting home. */
import type { AreaDetailsView } from "../../app/areaDetails";
import { NAME_LOADING } from "../areaName";
import { FLATS_FULL, nameFlat } from "../flatsSection";
import { getRentLeft } from "../monthlyCost";
import { buildPropertyLinks, normalizeOutcode } from "../propertyLinks";
import { getAreaNames, type AreaCosts } from "./figures";
import type { AreaActions } from "./panel";

export function Listings({
  view,
  costs: { monthlyTax, travel },
}: {
  readonly view: AreaDetailsView;
  readonly costs: AreaCosts;
}) {
  const { details, rentBedrooms, limits, engineSource } = view;
  const outcode = details.neighbourhood?.outcode;
  const cleaned = normalizeOutcode(outcode);
  const links = buildPropertyLinks(
    outcode,
    rentBedrooms,
    limits.maxRentGbp,
    getRentLeft(limits.maxTotalGbp, monthlyTax, travel.gbp),
  );
  // Made-up rents are no reason to look at real homes.
  if (engineSource === "demo") return null;
  if (!details.loading && links.length === 0) return null;
  return (
    <section className="inspector-section inspector-listings">
      <span className="inspector-listings__label">
        {cleaned && !details.loading ? `Rent in ${cleaned}` : "Homes to rent"}
      </span>
      {details.loading ? (
        // Hold the space of the links, which need the postcode area.
        <span className="listing-pill" style={{ visibility: "hidden" }}>
          {"\u00a0"}
        </span>
      ) : (
        <div className="inspector-listings__pills">
          {links.map(({ label, href }) => (
            <a
              key={label}
              className="listing-pill"
              href={href}
              target="_blank"
              rel="noopener noreferrer"
            >
              {label}
            </a>
          ))}
        </div>
      )}
    </section>
  );
}

/** Save a flat in the open area, or edit those already saved there. */
export function FlatsHere({
  view,
  actions,
}: {
  readonly view: AreaDetailsView;
  readonly actions: AreaActions;
}) {
  const { flats, full } = view.flatsHere;
  return (
    <div className="flats-here">
      <button
        type="button"
        className="home-link"
        disabled={full}
        title={full ? FLATS_FULL : ""}
        onClick={() => actions.onAddFlat(view.details.h3Index)}
      >
        Save a flat here
      </button>
      {flats.map((flat) => (
        <button
          key={flat.id}
          type="button"
          className="home-link"
          title="Edit this flat"
          onClick={() => actions.onEditFlat(flat)}
        >
          {nameFlat(flat)}
        </button>
      ))}
    </div>
  );
}

/** Mark the open area as the reader's current home to compare others against. */
export function SetHomeButton({
  view,
  actions,
}: {
  readonly view: AreaDetailsView;
  readonly actions: AreaActions;
}) {
  const { h3Index, loading } = view.details;
  if (view.home.home || loading || view.areaName === NAME_LOADING) return null;
  // An area that is only walked from can be far from any station.
  const name = view.areaName ?? getAreaNames(view)[0] ?? "This area";
  return (
    <button
      type="button"
      className="home-link home-link--set"
      title="Compare other areas with this one. Kept only in this browser."
      onClick={() => actions.onSetHome(h3Index, name)}
    >
      Set as home
    </button>
  );
}
