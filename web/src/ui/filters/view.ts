/** What every part of the filters is drawn from, and what it can change. */
import type { AspectKey } from "../../map/areaAspects";
import type { AreaLimits } from "../../map/areaLimits";
import type { MapInteractionMode } from "../../map/mapController";
import type { AppState } from "../../state/appState";
import type { CurrentHome } from "../../state/currentHome";
import type { FlatStore } from "../../state/flats";
import type {
  AccessMode,
  MaxChanges,
  PinInput,
  ReliabilityMode,
  RentBedroomBand,
  SchoolKey,
  WalkSpeed,
  WeekdayTrip,
} from "../../worker/types";
import type { LooserLimit } from "../findLooserLimits";
import type { FlatsSectionHandlers } from "../flatsSection";
import type { SavedSearch } from "../savedSearches";
import type { WorkplaceSearch, WorkplaceSlot } from "../search/workplaceSearch";
import type { ShareResult } from "../shareButton";
import type { TravelOptions } from "../travelMenus";

export interface ControlPanelHandlers {
  readonly onModeChange: (mode: ReliabilityMode) => void;
  readonly onTripChange: (trip: WeekdayTrip) => void;
  readonly onMorningArriveChange: (mins: number) => void;
  readonly onEveningDepartChange: (mins: number) => void;
  readonly onCutoffChange: (mins: number) => void;
  readonly onAccessModeChange: (mode: AccessMode) => void;
  readonly onParkingChange?: (gbpPerDay: number) => void;
  readonly onMaxAccessMinsChange: (mins: number) => void;
  readonly onWalkSpeedChange?: (walkSpeed: WalkSpeed) => void;
  readonly onMaxChangesChange?: (maxChanges: MaxChanges) => void;
  readonly onToggleIncludeBuses: (enabled: boolean) => void;
  readonly onToggleIncludeHighSpeed?: (enabled: boolean) => void;
  readonly onToggleTransitLines: (enabled: boolean) => void;
  readonly onMaxRentChange: (rentGbp: number) => void;
  /** Change what the budget covers, and so which limit holds its amount. */
  readonly onBudgetChange?: (
    budget: Pick<AppState, "maxRentGbp" | "areaLimits" | "isTotalBudget">,
  ) => void;
  readonly onTravelChange?: (options: Partial<TravelOptions>) => void;
  readonly onRentBedroomsChange: (band: RentBedroomBand) => void;
  readonly onChooseWorkplace: (slot: WorkplaceSlot, pin: PinInput) => void;
  readonly onRemoveWorkplace: (slot: WorkplaceSlot) => void;
  readonly onOfficeWalkChange?: (pin: "pinA" | "pinB", mins: string) => void;
  readonly onToggleDropPin: (mode: MapInteractionMode) => void;
  readonly onToggleMobileSheet: () => void;
  readonly onShare: () => Promise<ShareResult>;
  readonly onReset: () => void;
  readonly onResetFilters: () => void;
  readonly onSaveSearch?: (name: string) => boolean | void;
  readonly onApplySavedSearch?: (search: SavedSearch) => void;
  readonly onDeleteSavedSearch?: (id: string) => boolean | void;
  readonly onSavedPopoverOpenChange?: (open: boolean) => void;
  readonly onStartAddPlace?: () => void;
  readonly onStartSetHome?: () => void;
  readonly onHomeChange?: (home: CurrentHome | null) => void;
  readonly flats?: FlatsSectionHandlers;
  readonly onLoosen?: (settings: LooserLimit["settings"]) => void;
  readonly onAreaLimitsChange?: (limits: AreaLimits) => void;
  readonly onSchoolChange?: (key: SchoolKey) => void;
  readonly onWhatMattersChange?: (matters: readonly AspectKey[]) => void;
  readonly onQuickTripsChange?: (places: readonly PinInput[]) => void;
}

export interface FilterView {
  readonly state: AppState;
  readonly flats?: FlatStore;
}

export interface FilterProps extends FilterView {
  readonly handlers: ControlPanelHandlers;
  readonly workplaces: Readonly<Record<WorkplaceSlot, WorkplaceSearch>>;
}

/** Props for a section with controls that the opening screen can borrow. */
export interface LendingProps extends FilterProps {
  /** Leave those controls out, as they are on the opening screen for now. */
  readonly isLent: boolean;
}
