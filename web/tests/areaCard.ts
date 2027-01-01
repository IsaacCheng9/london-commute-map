import { flushSync } from "react-dom";
import type { AreaDetailsView } from "../src/app/areaDetails";
import { namePlace } from "../src/ui/areaName";
import { DEFAULT_PARKING_GBP } from "../src/ui/monthlyCost";
import type { HomeView } from "../src/ui/homeComparison";
import type { CompareState } from "../src/ui/areaDetails/header";
import { createAreaPanel, type AreaActions } from "../src/ui/areaDetails/panel";
import { getKnownTiming } from "../src/ui/trainFrequency";
import type { TravelOptions } from "../src/ui/travelMenus";
import {
  DEFAULT_COMMUTE_TIMES,
  DEFAULT_RENT_BEDROOM_BAND,
  DEFAULT_SCHOOL_KEY,
  type CommuteTimes,
  type EngineSource,
  type HexExplanation,
  type NearestPlaces,
  type ReliabilityMode,
  type RentBedroomBand,
  type ResolvedPin,
  type SchoolKey,
  type WeekdayTrip,
} from "../src/worker/types";

const noop = () => {};

/** Read an explanation, opening it under its row if that is where it goes. */
export function readNote(root: Element, label: string): string | undefined {
  const button = [...root.querySelectorAll<HTMLButtonElement>(".figure-info")].find(
    (node) => node.getAttribute("aria-label") === `Explain ${label}`,
  );
  if (!button?.hasAttribute("aria-expanded")) {
    return button?.getAttribute("aria-description") ?? undefined;
  }
  flushSync(() => button.click());
  const row = button.closest(".neighbourhood-row")!;
  const text = row.querySelector(".neighbourhood-row__note")!.textContent;
  flushSync(() => button.click());
  return text;
}

/** Read what the trains are like, as an answer and the rest. */
export function readFact(root: Element, id: string): string[] | undefined {
  const row = root.querySelector(`[data-train-fact="${id}"]`);
  return row ? [...row.querySelectorAll("dd")].map((one) => one.textContent) : undefined;
}

/** Fill in what a test leaves out of the area details. */
export class TestCard {
  private readonly card: ReturnType<typeof createAreaPanel>;
  private view?: AreaDetailsView;
  /** What stays the same from one area to the next. */
  private settings: Partial<AreaDetailsView> = {};

  constructor(
    root: HTMLElement,
    onClose: () => void,
    onToggleCompare: (h3Index: string) => void = noop,
    private readonly getPlaces?: (h3Index: string) => NearestPlaces | undefined,
    actions: Partial<AreaActions> = {},
  ) {
    this.card = createAreaPanel(root, {
      onClose,
      onExpandChange: noop,
      onToggleCompare,
      onShare: async () => "idle",
      onModeChange: noop,
      onSchoolChange: noop,
      onTravelChange: noop,
      onSetHome: noop,
      onEditHome: noop,
      onAddFlat: noop,
      onEditFlat: noop,
      onOpenArea: noop,
      onStep: noop,
      ...actions,
    });
  }

  render(
    details: HexExplanation,
    mode: ReliabilityMode,
    trip: WeekdayTrip,
    pinA: ResolvedPin,
    pinB: ResolvedPin | null,
    engineSource: EngineSource,
    times: Partial<CommuteTimes> = {},
    rentBedrooms: RentBedroomBand = DEFAULT_RENT_BEDROOM_BAND,
    compare: CompareState = { pinned: false, count: 0, max: 3 },
    maxRentGbp = 4000,
    lineStatuses?: AreaDetailsView["lineStatuses"],
  ): void {
    this.view = {
      details,
      areaName: namePlace(details.h3Index, details.bestStationName),
      mode,
      chosenMode: mode,
      trip,
      pinA,
      pinB,
      engineSource,
      times: { ...DEFAULT_COMMUTE_TIMES, ...times },
      rentBedrooms,
      compare,
      limits: { maxCutoffMins: 60, maxRentGbp, fitsOthers: true, pending: false },
      lineStatuses,
      schoolKey: DEFAULT_SCHOOL_KEY,
      drives: false,
      travel: { officeDays: 5, railcard: "none", parkingGbp: DEFAULT_PARKING_GBP },
      home: { home: null },
      commuteByTime: null,
      backups: undefined,
      trainFrequency: getKnownTiming(details),
      flatsHere: { flats: [], full: false },
      places: this.getPlaces?.(details.h3Index),
      ...this.settings,
    };
    this.card.draw(this.view);
  }

  /** Change some of what is shown, now and for the next area. */
  change(settings: Partial<AreaDetailsView>): void {
    this.settings = { ...this.settings, ...settings };
    if (!this.view) return;
    this.view = { ...this.view, ...settings };
    this.card.draw(this.view);
  }

  setSchoolKey = (schoolKey: SchoolKey) => this.change({ schoolKey });
  setTravelOptions = (travel: TravelOptions) => this.change({ travel });
  setHome = (home: HomeView) => this.change({ home });

  updateLiveStatuses(lineStatuses: AreaDetailsView["lineStatuses"]): void {
    this.view = { ...this.view!, lineStatuses };
    this.card.draw(this.view);
  }

  showPlaces(): void {
    this.view = {
      ...this.view!,
      places: this.getPlaces?.(this.view!.details.h3Index),
    };
    this.card.draw(this.view);
  }

  dispose = () => this.card.dispose();
}
