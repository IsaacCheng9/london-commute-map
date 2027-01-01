/** Keep what each workplace's box is doing, for the filters to draw. */
import type { PinInput } from "../../worker/types";
import { isWithinLondonBounds } from "./places";
import { Searcher } from "./searcher";

export type WorkplaceSlot = "A" | "B";

export class WorkplaceSearch {
  public readonly searcher: Searcher;
  /** Whether its suggestions or office areas are open. */
  public isOpen = false;
  /** Whether the box holds what was typed, not the workplace in use. */
  public isTyped = false;

  constructor(
    private readonly onChoose: (pin: PinInput) => void,
    private readonly onChange: () => void,
  ) {
    this.searcher = new Searcher(
      { onSetWorkplace: (place) => this.choose(place) },
      { adding: "workplace" },
      onChange,
    );
  }

  /** What was typed but not chosen yet. */
  public get text(): string {
    return this.searcher.view.query.trim();
  }

  public open(): void {
    this.isOpen = true;
    this.searcher.reopen();
    this.onChange();
  }

  public type(text: string): void {
    this.isOpen = true;
    this.isTyped = true;
    this.searcher.type(text);
  }

  /** Do what Enter does, and show any question it asks. */
  public submit(): void {
    this.isOpen = true;
    this.searcher.submit();
  }

  /** Close it and name the workplace in use again, unless text is to be kept. */
  public leave(keepsText = false): void {
    this.isOpen = false;
    if (keepsText && this.text) {
      this.searcher.leave();
    } else {
      this.isTyped = false;
      this.searcher.startAgain();
    }
    this.onChange();
  }

  public choose({ lng, lat, label, hubId }: PinInput): void {
    this.isTyped = false;
    this.searcher.startAgain();
    if (isWithinLondonBounds(lat, lng)) {
      // Close it after this. A second workplace's box goes if it is closed with
      // no workplace, and would take the keyboard's place with it.
      this.onChoose({ lng, lat, label, ...(hubId && { hubId }) });
      this.isOpen = false;
      this.onChange();
    } else {
      this.searcher.setFeedback(`${label} is too far from London for this map.`);
    }
  }
}
