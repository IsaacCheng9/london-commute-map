/** What the filters can change. */
import type { AspectKey } from "../../map/areaAspects";
import type { AreaLimits } from "../../map/areaLimits";
import type { MapInteractionMode } from "../../map/mapController";
import type { CurrentHome } from "../../state/currentHome";
import type {
  AccessMode,
  MaxChanges,
  OfficeHub,
  PinInput,
  ReliabilityMode,
  RentBedroomBand,
  WalkSpeed,
  WeekdayTrip,
} from "../../worker/types";
import type { FlatsSectionHandlers } from "../flatsSection";
import type { SavedSearch } from "../savedSearches";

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
  readonly onRentBedroomsChange: (band: RentBedroomBand) => void;
  readonly onSelectHubA: (hub: OfficeHub) => void;
  readonly onSelectHubB: (hub: OfficeHub) => void;
  readonly onOfficeWalkChange?: (pin: "pinA" | "pinB", mins: string) => void;
  readonly onToggleCoupleMode: (enabled: boolean) => void;
  readonly onToggleDropPin: (mode: MapInteractionMode) => void;
  readonly onToggleMobileSheet: () => void;
  readonly onShareLink: () => Promise<boolean> | boolean;
  readonly onReset: () => void;
  readonly onSaveSearch?: (name: string) => boolean | void;
  readonly onApplySavedSearch?: (search: SavedSearch) => void;
  readonly onDeleteSavedSearch?: (id: string) => boolean | void;
  readonly onSavedPopoverOpenChange?: (open: boolean) => void;
  readonly onStartAddPlace?: () => void;
  readonly onStartSetHome?: () => void;
  readonly onHomeChange?: (home: CurrentHome | null) => void;
  readonly flats?: FlatsSectionHandlers;
  readonly onAreaLimitsChange?: (limits: AreaLimits) => void;
  readonly onWhatMattersChange?: (matters: readonly AspectKey[]) => void;
  readonly onQuickTripsChange?: (places: readonly PinInput[]) => void;
}
