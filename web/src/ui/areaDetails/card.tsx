/** Lay out the area details: the header, the answer, then the sections. */
import type { AreaDetailsView } from "../../app/areaDetails";
import { describeHome } from "../homeComparison";
import { Answer } from "./answer";
import { getCommuteSection } from "./commute";
import { getCostSection } from "./cost";
import { getCosts, getTravelOptions } from "./figures";
import { Fold, type LastHeights } from "./fold";
import { Header } from "./header";
import { FlatsHere, Listings } from "./homes";
import { getNeighbourhoodSection } from "./neighbourhood";
import type { AreaActions } from "./panel";
import { getQuickTripsSection } from "./quickTrips";

/** Set the area against the reader's current home, if they gave one. */
function HomeLine({
  view,
  onEditHome,
}: {
  readonly view: AreaDetailsView;
  readonly onEditHome: () => void;
}) {
  const { details, mode, rentBedrooms, pinB } = view;
  const { home, homeDetails } = view.home;
  const text = describeHome(
    details,
    details.loading ? { home } : { home, homeDetails },
    {
      mode,
      rentBedrooms,
      twoWorkplaces: pinB !== null,
      travel: getTravelOptions(view),
    },
  );
  if (!text) return null;
  return (
    <div className="home-line">
      <strong>{text.line}</strong>
      <button
        type="button"
        className="home-link"
        aria-label="Edit current home"
        onClick={onEditHome}
      >
        Edit
      </button>
      <span>{text.typical}</span>
    </div>
  );
}

export function Card({
  view,
  actions,
  lastHeights,
}: {
  /** What to show, or null while no area is open. */
  readonly view: AreaDetailsView | null;
  readonly actions: AreaActions;
  readonly lastHeights: LastHeights;
}) {
  if (!view) return null;
  const costs = getCosts(view);
  const sections = [
    getCommuteSection(view, actions),
    getCostSection(view, costs, actions),
    getNeighbourhoodSection(view, actions),
    getQuickTripsSection(view),
  ];
  return (
    <>
      <Header view={view} actions={actions} />
      <div className="inspector-card__body">
        <Answer view={view} costs={costs} />
        <HomeLine view={view} onEditHome={actions.onEditHome} />
        {sections.map(
          (section) =>
            section && (
              <Fold
                key={section.key}
                section={section}
                lastHeights={lastHeights}
              />
            ),
        )}
        <Listings view={view} />
        <FlatsHere view={view} actions={actions} />
      </div>
    </>
  );
}
