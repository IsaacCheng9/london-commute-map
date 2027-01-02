/** Lay out the area details: the header, the answer, then the sections. */
import "./areaDetails.css";
import type { AreaDetailsView } from "../../app/areaDetails";
import { ExpandButton } from "../expandButton";
import { describeHome } from "../homeComparison";
import { Answer } from "./answer";
import { getCommuteSection } from "./commute";
import { getCostSection } from "./cost";
import { getCosts, getTravelOptions } from "./figures";
import { Fold, type LastHeights, type Section } from "./fold";
import { Header } from "./header";
import { FlatsHere, Listings, SetHomeButton } from "./homes";
import { getNeighbourhoodSection } from "./neighbourhood";
import type { AreaActions } from "./panel";
import { getQuickTripsSection } from "./quickTrips";
import { getSimilarSection } from "./similar";
import { StepButtons } from "./steps";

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
  isExpanded,
  onToggleExpanded,
}: {
  /** What to show, or null while no area is open. */
  readonly view: AreaDetailsView | null;
  readonly actions: AreaActions;
  readonly lastHeights: LastHeights;
  readonly isExpanded: boolean;
  readonly onToggleExpanded: () => void;
}) {
  if (!view) return null;
  const costs = getCosts(view);
  const draw = (section: Section | null) =>
    section && (
      <Fold
        key={section.key}
        section={section}
        lastHeights={lastHeights}
        isExpanded={isExpanded}
      />
    );
  return (
    <>
      {view.steps && <StepButtons steps={view.steps} onStep={actions.onStep} />}
      <Header view={view} actions={actions}>
        <ExpandButton isExpanded={isExpanded} onToggle={onToggleExpanded} />
      </Header>
      <div className="inspector-card__body">
        <Answer view={view} costs={costs} />
        <HomeLine view={view} onEditHome={actions.onEditHome} />
        {/* These are columns only while the card is expanded. */}
        <div className="inspector-card__column">
          {draw(getCommuteSection(view, actions))}
        </div>
        <div className="inspector-card__column">
          {draw(getCostSection(view, costs, actions))}
          {draw(getNeighbourhoodSection(view, actions))}
        </div>
        <div className="inspector-card__column">
          {draw(getQuickTripsSection(view))}
          {draw(getSimilarSection(view, actions))}
          <Listings view={view} costs={costs} />
          <div className="inspector-card__footer-actions">
            <FlatsHere view={view} actions={actions} />
            <SetHomeButton view={view} actions={actions} />
          </div>
        </div>
      </div>
    </>
  );
}
