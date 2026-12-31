import type { ControlPanel } from "./controlPanel";
import type { LocationSearch } from "./search/locationSearch";
import { isWithinLondonBounds } from "./search/places";
import { rememberWelcomeSeen } from "./welcomeGuide";
import type { PinInput } from "../worker/types";

const HTML = `
  <div class="welcome-guide__scroll">
    <p id="opening-name">London Commute Map</p>
    <h2 id="opening-title" tabindex="-1" autofocus>Where do you work?</h2>
    <p id="opening-lead">This map shows how long it takes to get to work from areas in and around London, allowing for delays, and what homes there cost to rent.</p>
    <div class="opening-screen__chosen" role="status"></div>
    <h3 id="opening-access">How would you get to the station?</h3>
    <h3 id="opening-limits">Limits (optional)</h3>
  </div>
  <footer class="welcome-guide__footer">
    <button type="button" class="home-link">Just show me the map</button>
    <button type="button" class="welcome-guide__open">Show the map</button>
  </footer>`;

/**
 * Ask a first-time visitor where they work, while the map loads behind. This
 * borrows the panel's own controls, so each choice reaches the map at once and
 * is kept however the screen is closed.
 */
export class OpeningScreen {
  private readonly dialog = document.createElement("dialog");
  private readonly caption: HTMLElement;

  constructor(
    { searchContainer, essentials }: ControlPanel,
    private readonly search: LocationSearch,
    onClose: () => void,
  ) {
    this.dialog.className = "welcome-guide opening-screen";
    this.dialog.setAttribute("aria-labelledby", "opening-name opening-title");
    this.dialog.setAttribute("aria-describedby", "opening-lead");
    this.dialog.innerHTML = HTML;
    const gaps = essentials.map(() => document.createComment(""));
    essentials.forEach((control, index) => control.replaceWith(gaps[index]!));
    const [caption, presets, access, ...limits] = essentials;
    this.caption = caption!;
    this.find(".opening-screen__chosen").before(searchContainer, presets!);
    this.find("#opening-access").after(access!);
    this.find("#opening-limits").after(...limits);
    search.clear("workplace");

    this.find(".home-link").addEventListener("click", () => this.dialog.close());
    this.find(".welcome-guide__open").addEventListener("click", () => {
      const input = this.find<HTMLInputElement>(".search-input");
      if (!input.value.trim() && this.caption.isConnected) {
        this.dialog.close();
        return;
      }
      input.focus();
      if (!input.value.trim()) search.setFeedback("Choose where you work first.");
      // Look up what was typed but not chosen, rather than ignore it.
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    });
    this.dialog.addEventListener("close", () => {
      rememberWelcomeSeen();
      gaps.forEach((gap, index) => gap.replaceWith(essentials[index]!));
      search.clear();
      onClose();
      this.dialog.remove();
    });
    document.body.append(this.dialog);
    this.dialog.showModal();
  }

  /** Show a workplace, or return false if the map can't use or has it. */
  public accept({ label, lat, lng, hubId }: PinInput, current: PinInput): boolean {
    const searched = document.activeElement?.closest(".search-box");
    this.search.clear("workplace");
    if (!isWithinLondonBounds(lat, lng)) {
      this.search.setFeedback(`${label} is too far from London for this map.`);
      return false;
    }
    const chosen = this.find(".opening-screen__chosen");
    chosen.replaceChildren("Your workplace: ", this.caption);
    // Put a phone's keyboard away after a search, and move on to the next question.
    if (searched) this.find(".access-ways input").focus();
    return !hubId || hubId !== current.hubId;
  }

  private find<T extends HTMLElement>(selector: string): T {
    return this.dialog.querySelector<T>(selector)!;
  }
}
