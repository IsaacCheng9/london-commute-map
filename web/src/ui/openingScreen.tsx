import type { PinInput } from "../worker/types";
import type { ControlPanel } from "./controlPanel";
import { focusFirst, showDialog } from "./dialog";
import type { LocationSearch } from "./search/locationSearch";
import { isWithinLondonBounds } from "./search/places";
import { rememberWelcomeSeen } from "./welcomeSeen";

export type OpeningScreen = ReturnType<typeof showOpeningScreen>;

interface QuestionsProps {
  readonly onSkip: () => void;
  readonly onShowMap: () => void;
}

function Questions({ onSkip, onShowMap }: QuestionsProps) {
  return (
    <>
      <div className="welcome-guide__scroll">
        <p id="opening-name">London Commute Map</p>
        <h2 id="opening-title" tabIndex={-1} ref={focusFirst}>
          Where do you work?
        </h2>
        <p id="opening-lead">
          This map shows how long it takes to get to work from areas in and
          around London, allowing for delays, and what homes there cost to rent.
        </p>
        <div className="opening-screen__chosen" role="status" />
        <h3 id="opening-access">How would you get to the station?</h3>
        <h3 id="opening-limits">Limits (optional)</h3>
      </div>
      <footer className="welcome-guide__footer">
        <button type="button" className="home-link" onClick={onSkip}>
          Just show me the map
        </button>
        <button
          type="button"
          className="welcome-guide__open"
          onClick={onShowMap}
        >
          Show the map
        </button>
      </footer>
    </>
  );
}

/**
 * Ask a first-time visitor where they work, while the map loads behind. This
 * borrows the panel's own controls, so each choice reaches the map at once and
 * is kept however the screen is closed. React leaves them alone, as it draws
 * the questions around them only once.
 */
export function showOpeningScreen(
  { searchContainer, essentials }: ControlPanel,
  search: LocationSearch,
  onClose: () => void,
) {
  const gaps = essentials.map(() => document.createComment(""));
  const [caption, presets, access, ...limits] = essentials;
  const find = <T extends HTMLElement>(selector: string): T =>
    dialog.querySelector<T>(selector)!;

  function showMap(): void {
    // Look up what was typed but not chosen, rather than ignore it.
    if (!search.hasText() && caption!.isConnected) dialog.close();
    else if (!search.submit()) {
      search.setFeedback("Choose where you work first.");
    }
  }

  const dialog = showDialog(
    document.body,
    {
      className: "welcome-guide opening-screen",
      labelledBy: "opening-name opening-title",
      describedBy: "opening-lead",
      // The search box closes its suggestions on Escape first.
      leavesEscape: true,
      onClose() {
        rememberWelcomeSeen();
        gaps.forEach((gap, index) => gap.replaceWith(essentials[index]!));
        search.clear();
        onClose();
      },
    },
    <Questions onSkip={() => dialog.close()} onShowMap={showMap} />,
  );
  essentials.forEach((control, index) => control.replaceWith(gaps[index]!));
  find(".opening-screen__chosen").before(searchContainer, presets!);
  find("#opening-access").after(access!);
  find("#opening-limits").after(...limits);
  search.clear("workplace");

  return {
    /** Show a workplace, or return false if the map can't use or has it. */
    accept({ label, lat, lng, hubId }: PinInput, current: PinInput): boolean {
      const searched = document.activeElement?.closest(".search-box");
      search.clear("workplace");
      if (!isWithinLondonBounds(lat, lng)) {
        search.setFeedback(`${label} is too far from London for this map.`);
        return false;
      }
      find(".opening-screen__chosen").replaceChildren(
        "Your workplace: ",
        caption!,
      );
      // Put a phone's keyboard away after a search, and move on to the next question.
      if (searched) find(".access-ways input").focus();
      return !hubId || hubId !== current.hubId;
    },
  };
}
