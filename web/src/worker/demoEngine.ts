import { cellToLatLng, gridDisk, latLngToCell } from "h3-js";
import {
  capWithDirectWalk,
  directWalkCapMins,
  estimateDirectWalkMins,
  formatDirectWalkDriver,
  getDirectWalkAlternative,
  isDirectWalkBetterOrEqual,
} from "./directWalk";
import { isSouthOfThames, walkingDistanceMetres } from "./thames";
import { nameOffice } from "../ui/officeWalk";
import { isAtGatwick, type Gateway } from "./gatwick";
import {
  HEATHROW_PIN,
  QUICK_TRIP_PRESETS,
  findGateways,
} from "./quickTripPresets";
import {
  buildTransitNetworkOverlay,
  type TransitNetworkOverlay,
  type TransitSegmentInput,
} from "./transitNetwork";
import {
  DEFAULT_ACCESS_MODE,
  OFFICE_HUBS,
  clampMaxAccessMins,
  describeAccessLimit,
  describeAllowedRoute,
  getOfficeHub,
  hubToPinInput,
  isHomebound,
  capAccessMins,
  hasWay,
  waysIn,
  isWorthDriving,
  withoutDriving,
  SCHOOL_KEYS,
  type AccessMode,
  type AreaFigures,
  type AreaRoutes,
  type AreaRoutesRequest,
  type CommuteTimes,
  type CrimeSummary,
  type HexCommuteCell,
  type HexExplanation,
  type IsochroneRequest,
  type IsochroneResponse,
  type MaxChanges,
  type NeighbourhoodSummary,
  type PinInput,
  type QuickCheckTrips,
  type QuickTripPlaceTime,
  type QuickTripTimes,
  type ReliabilityMode,
  type ResolvedAccessMode,
  type ResolvedPin,
  type RouteLeg,
  type SchoolWalks,
  type TransitMode,
  type WeekdayTrip,
} from "./types";

interface StationDef {
  readonly id: string;
  readonly name: string;
  readonly lng: number;
  readonly lat: number;
  readonly baseRentGbp: number;
  readonly basePriceKGbp: number;
  readonly catchmentRings: number;
}

interface LineProfile {
  readonly id: string;
  readonly name: string;
  readonly operator: string;
  readonly mode: TransitMode;
  readonly scheduledWaitMins: number;
  readonly p50DelayMins: number;
  readonly p90DelayMins: number;
  readonly p50Stretch: number;
  readonly p90Stretch: number;
  readonly cancelRatePct: number;
  readonly satLateWaitMins: number;
  readonly satLateExtraMins: number;
  readonly satLateStretch: number;
}

interface EdgeDef {
  readonly from: string;
  readonly to: string;
  readonly lineId: string;
  readonly scheduledMins: number;
}

interface CandidateWalk {
  readonly stationId: string;
  readonly walkMins: number;
  readonly cycleMins: number;
  readonly driveMins: number;
}

interface HexGeometryMeta {
  readonly h3Index: string;
  readonly lat: number;
  readonly lng: number;
  readonly walks: readonly CandidateWalk[];
  readonly medianRentGbp: number;
  readonly medianRent1BedGbp: number;
  readonly medianRent2BedGbp: number;
  readonly medianRent3BedGbp: number;
  readonly medianPriceKGbp: number;
  readonly crime: CrimeSummary;
  readonly neighbourhood?: NeighbourhoodSummary;
}

interface TransitPathResult {
  readonly totalMins: number;
  readonly legs: readonly RouteLeg[];
}

/** Route with the late Saturday profile too, which only this engine has. */
type DemoProfile = ReliabilityMode | "sat_late";

const DEMO_DAYS = {
  scheduled: "with no delays",
  p50: "on a typical day",
  p90: "on a bad day",
};
const DEMO_NOTICE =
  "Delay, housing and crime figures are made up for this example.";
const MAX_ROUTABLE_MINS = 150;
const TRANSFER_PENALTY_MINS = 4;
const SAT_LATE_TRANSFER_PENALTY_MINS = 6;
const WALK_SPEED_M_PER_MIN = 75;
const STREET_DETOUR_FACTOR = 1.25;
const CYCLE_DETOUR_FACTOR = 1.3;
const CYCLE_SPEED_KM_PER_HOUR = 15;
const CYCLE_OVERHEAD_MINS = 2;
const DRIVE_SPEED_KM_PER_HOUR = 25;
const PARKING_MINS = 5;
const DEMO_LAST_SOLD_BASE_DAYS = Date.UTC(2026, 8, 1) / 86_400_000;
const DEMO_CRIME_MONTHS_COVERED = 12;
const DEMO_CRIME_LATEST_YEAR_MONTH = 2026 * 12 + 9; // Oct 2026

interface StationCrimeProfile {
  readonly baseRatePer1k: number;
  readonly highFootfall?: boolean;
}

const DEMO_STATION_CRIME: Readonly<Record<string, StationCrimeProfile>> = {
  // Central & high-footfall hubs (~120-180 / 1k)
  oxford_circus: { baseRatePer1k: 175, highFootfall: true },
  tottenham_court_road: { baseRatePer1k: 172, highFootfall: true },
  bank: { baseRatePer1k: 168, highFootfall: true },
  bond_street: { baseRatePer1k: 162, highFootfall: true },
  green_park: { baseRatePer1k: 156, highFootfall: true },
  kings_cross: { baseRatePer1k: 152, highFootfall: true },
  liverpool_street: { baseRatePer1k: 148, highFootfall: true },
  victoria: { baseRatePer1k: 145, highFootfall: true },
  waterloo: { baseRatePer1k: 142, highFootfall: true },
  euston: { baseRatePer1k: 140, highFootfall: true },
  london_bridge: { baseRatePer1k: 138, highFootfall: true },
  farringdon: { baseRatePer1k: 135, highFootfall: true },
  paddington: { baseRatePer1k: 132, highFootfall: true },
  old_street: { baseRatePer1k: 128, highFootfall: true },
  stratford: { baseRatePer1k: 126, highFootfall: true },
  camden_town: { baseRatePer1k: 124, highFootfall: true },
  canary_wharf: { baseRatePer1k: 122, highFootfall: true },

  // Inner residential areas (~55-88 / 1k)
  whitechapel: { baseRatePer1k: 86 },
  brixton: { baseRatePer1k: 84 },
  finsbury_park: { baseRatePer1k: 82 },
  dalston_junction: { baseRatePer1k: 80 },
  hackney_central: { baseRatePer1k: 78 },
  peckham_rye: { baseRatePer1k: 76 },
  east_croydon: { baseRatePer1k: 75 },
  tottenham_hale: { baseRatePer1k: 74 },
  shepherds_bush: { baseRatePer1k: 72 },
  barking: { baseRatePer1k: 70 },
  woolwich: { baseRatePer1k: 68 },
  lewisham: { baseRatePer1k: 67 },
  hammersmith: { baseRatePer1k: 66 },
  ilford: { baseRatePer1k: 65 },
  highbury_islington: { baseRatePer1k: 64 },
  clapham_junction: { baseRatePer1k: 62 },
  canada_water: { baseRatePer1k: 60 },
  walthamstow_central: { baseRatePer1k: 59 },
  tooting_broadway: { baseRatePer1k: 58 },
  greenwich: { baseRatePer1k: 57 },
  west_hampstead: { baseRatePer1k: 56 },
  balham: { baseRatePer1k: 55 },

  // Leafy outer suburbs & commuter belt (~25-48 / 1k)
  slough: { baseRatePer1k: 48 },
  watford_junction: { baseRatePer1k: 47 },
  ealing_broadway: { baseRatePer1k: 46 },
  romford: { baseRatePer1k: 46 },
  abbey_wood: { baseRatePer1k: 45 },
  reading: { baseRatePer1k: 45 },
  enfield_town: { baseRatePer1k: 44 },
  harrow_on_the_hill: { baseRatePer1k: 41 },
  finchley_central: { baseRatePer1k: 39 },
  bromley_south: { baseRatePer1k: 38 },
  hatfield: { baseRatePer1k: 37 },
  guildford: { baseRatePer1k: 35 },
  wimbledon: { baseRatePer1k: 34 },
  st_albans: { baseRatePer1k: 33 },
  surbiton: { baseRatePer1k: 32 },
  maidenhead: { baseRatePer1k: 32 },
  richmond: { baseRatePer1k: 31 },
  welwyn_garden_city: { baseRatePer1k: 31 },
  high_barnet: { baseRatePer1k: 30 },
  twickenham: { baseRatePer1k: 29 },
  potters_bar: { baseRatePer1k: 28 },
  sevenoaks: { baseRatePer1k: 27 },
  shenfield: { baseRatePer1k: 26 },
};

interface StationNeighbourhoodProfile {
  readonly boroughName: string;
  readonly outcode: string;
  readonly councilTaxBandDGbp: number;
  readonly parkWalkMins: number;
  readonly supermarketWalkMins: number;
  readonly gymWalkMins: number;
  /** Set for stations close to a major hospital; estimated otherwise. */
  readonly hospitalWalkMins?: number;
  readonly gigabitPct: number;
  readonly no2Ugm3: number;
  readonly pm25Ugm3: number;
}

const DEMO_STATION_NEIGHBOURHOOD: Readonly<
  Record<string, StationNeighbourhoodProfile>
> = {
  kings_cross: {
    boroughName: "Camden",
    outcode: "N1C",
    councilTaxBandDGbp: 2102,
    parkWalkMins: 6,
    supermarketWalkMins: 3,
    gymWalkMins: 3,
    gigabitPct: 93,
    no2Ugm3: 27.4,
    pm25Ugm3: 11.2,
  },
  bank: {
    boroughName: "City of London",
    outcode: "EC3V",
    councilTaxBandDGbp: 1285,
    parkWalkMins: 8,
    supermarketWalkMins: 2,
    gymWalkMins: 2,
    gigabitPct: 96,
    no2Ugm3: 31.2,
    pm25Ugm3: 11.8,
  },
  canary_wharf: {
    boroughName: "Tower Hamlets",
    outcode: "E14",
    councilTaxBandDGbp: 1740,
    parkWalkMins: 5,
    supermarketWalkMins: 3,
    gymWalkMins: 2,
    gigabitPct: 97,
    no2Ugm3: 25.1,
    pm25Ugm3: 10.6,
  },
  paddington: {
    boroughName: "Westminster",
    outcode: "W2",
    councilTaxBandDGbp: 1018,
    parkWalkMins: 4,
    supermarketWalkMins: 3,
    gymWalkMins: 3,
    hospitalWalkMins: 4,
    gigabitPct: 92,
    no2Ugm3: 28.6,
    pm25Ugm3: 11.4,
  },
  victoria: {
    boroughName: "Westminster",
    outcode: "SW1V",
    councilTaxBandDGbp: 1018,
    parkWalkMins: 6,
    supermarketWalkMins: 2,
    gymWalkMins: 3,
    gigabitPct: 91,
    no2Ugm3: 29.1,
    pm25Ugm3: 11.5,
  },
  old_street: {
    boroughName: "Islington",
    outcode: "EC1V",
    councilTaxBandDGbp: 2010,
    parkWalkMins: 7,
    supermarketWalkMins: 2,
    gymWalkMins: 2,
    gigabitPct: 94,
    no2Ugm3: 28.2,
    pm25Ugm3: 11.3,
  },
  stratford: {
    boroughName: "Newham",
    outcode: "E15",
    councilTaxBandDGbp: 1860,
    parkWalkMins: 4,
    supermarketWalkMins: 3,
    gymWalkMins: 4,
    gigabitPct: 95,
    no2Ugm3: 24.3,
    pm25Ugm3: 10.4,
  },
  farringdon: {
    boroughName: "Islington",
    outcode: "EC1M",
    councilTaxBandDGbp: 2010,
    parkWalkMins: 7,
    supermarketWalkMins: 2,
    gymWalkMins: 3,
    hospitalWalkMins: 8,
    gigabitPct: 95,
    no2Ugm3: 29.4,
    pm25Ugm3: 11.5,
  },
  liverpool_street: {
    boroughName: "City of London",
    outcode: "EC2M",
    councilTaxBandDGbp: 1285,
    parkWalkMins: 8,
    supermarketWalkMins: 2,
    gymWalkMins: 2,
    gigabitPct: 96,
    no2Ugm3: 30.8,
    pm25Ugm3: 11.7,
  },
  waterloo: {
    boroughName: "Lambeth",
    outcode: "SE1",
    councilTaxBandDGbp: 1996,
    parkWalkMins: 5,
    supermarketWalkMins: 3,
    gymWalkMins: 3,
    hospitalWalkMins: 10,
    gigabitPct: 94,
    no2Ugm3: 27.9,
    pm25Ugm3: 11.1,
  },
  london_bridge: {
    boroughName: "Southwark",
    outcode: "SE1",
    councilTaxBandDGbp: 1870,
    parkWalkMins: 6,
    supermarketWalkMins: 2,
    gymWalkMins: 3,
    hospitalWalkMins: 4,
    gigabitPct: 95,
    no2Ugm3: 28.5,
    pm25Ugm3: 11.2,
  },
  euston: {
    boroughName: "Camden",
    outcode: "NW1",
    councilTaxBandDGbp: 2102,
    parkWalkMins: 5,
    supermarketWalkMins: 3,
    gymWalkMins: 3,
    hospitalWalkMins: 6,
    gigabitPct: 92,
    no2Ugm3: 29.8,
    pm25Ugm3: 11.6,
  },
  bond_street: {
    boroughName: "Westminster",
    outcode: "W1C",
    councilTaxBandDGbp: 1018,
    parkWalkMins: 5,
    supermarketWalkMins: 2,
    gymWalkMins: 2,
    gigabitPct: 90,
    no2Ugm3: 30.2,
    pm25Ugm3: 11.7,
  },
  oxford_circus: {
    boroughName: "Westminster",
    outcode: "W1B",
    councilTaxBandDGbp: 1018,
    parkWalkMins: 6,
    supermarketWalkMins: 2,
    gymWalkMins: 2,
    gigabitPct: 91,
    no2Ugm3: 31.0,
    pm25Ugm3: 11.8,
  },
  tottenham_court_road: {
    boroughName: "Westminster",
    outcode: "W1D",
    councilTaxBandDGbp: 1018,
    parkWalkMins: 4,
    supermarketWalkMins: 2,
    gymWalkMins: 2,
    hospitalWalkMins: 11,
    gigabitPct: 91,
    no2Ugm3: 30.6,
    pm25Ugm3: 11.7,
  },
  green_park: {
    boroughName: "Westminster",
    outcode: "W1J",
    councilTaxBandDGbp: 1018,
    parkWalkMins: 2,
    supermarketWalkMins: 4,
    gymWalkMins: 3,
    gigabitPct: 89,
    no2Ugm3: 27.6,
    pm25Ugm3: 11.0,
  },
  whitechapel: {
    boroughName: "Tower Hamlets",
    outcode: "E1",
    councilTaxBandDGbp: 1740,
    parkWalkMins: 6,
    supermarketWalkMins: 3,
    gymWalkMins: 4,
    hospitalWalkMins: 3,
    gigabitPct: 94,
    no2Ugm3: 27.1,
    pm25Ugm3: 11.0,
  },
  finsbury_park: {
    boroughName: "Islington",
    outcode: "N4",
    councilTaxBandDGbp: 2010,
    parkWalkMins: 3,
    supermarketWalkMins: 3,
    gymWalkMins: 4,
    gigabitPct: 90,
    no2Ugm3: 22.8,
    pm25Ugm3: 10.1,
  },
  highbury_islington: {
    boroughName: "Islington",
    outcode: "N1",
    councilTaxBandDGbp: 2010,
    parkWalkMins: 3,
    supermarketWalkMins: 2,
    gymWalkMins: 3,
    gigabitPct: 91,
    no2Ugm3: 24.5,
    pm25Ugm3: 10.5,
  },
  camden_town: {
    boroughName: "Camden",
    outcode: "NW1",
    councilTaxBandDGbp: 2102,
    parkWalkMins: 4,
    supermarketWalkMins: 2,
    gymWalkMins: 3,
    gigabitPct: 91,
    no2Ugm3: 25.6,
    pm25Ugm3: 10.7,
  },
  west_hampstead: {
    boroughName: "Camden",
    outcode: "NW6",
    councilTaxBandDGbp: 2102,
    parkWalkMins: 6,
    supermarketWalkMins: 3,
    gymWalkMins: 4,
    gigabitPct: 88,
    no2Ugm3: 21.9,
    pm25Ugm3: 9.8,
  },
  finchley_central: {
    boroughName: "Barnet",
    outcode: "N3",
    councilTaxBandDGbp: 2050,
    parkWalkMins: 5,
    supermarketWalkMins: 4,
    gymWalkMins: 6,
    gigabitPct: 86,
    no2Ugm3: 19.2,
    pm25Ugm3: 9.2,
  },
  high_barnet: {
    boroughName: "Barnet",
    outcode: "EN5",
    councilTaxBandDGbp: 2050,
    parkWalkMins: 4,
    supermarketWalkMins: 5,
    gymWalkMins: 7,
    gigabitPct: 84,
    no2Ugm3: 16.8,
    pm25Ugm3: 8.7,
  },
  potters_bar: {
    boroughName: "Hertsmere",
    outcode: "EN6",
    councilTaxBandDGbp: 2210,
    parkWalkMins: 5,
    supermarketWalkMins: 5,
    gymWalkMins: 8,
    gigabitPct: 82,
    no2Ugm3: 15.6,
    pm25Ugm3: 8.4,
  },
  hatfield: {
    boroughName: "Welwyn Hatfield",
    outcode: "AL10",
    councilTaxBandDGbp: 2180,
    parkWalkMins: 6,
    supermarketWalkMins: 5,
    gymWalkMins: 7,
    gigabitPct: 85,
    no2Ugm3: 15.2,
    pm25Ugm3: 8.2,
  },
  welwyn_garden_city: {
    boroughName: "Welwyn Hatfield",
    outcode: "AL8",
    councilTaxBandDGbp: 2180,
    parkWalkMins: 4,
    supermarketWalkMins: 4,
    gymWalkMins: 6,
    gigabitPct: 86,
    no2Ugm3: 14.4,
    pm25Ugm3: 8.0,
  },
  st_albans: {
    boroughName: "St Albans",
    outcode: "AL1",
    councilTaxBandDGbp: 2285,
    parkWalkMins: 5,
    supermarketWalkMins: 4,
    gymWalkMins: 6,
    gigabitPct: 87,
    no2Ugm3: 14.9,
    pm25Ugm3: 8.1,
  },
  watford_junction: {
    boroughName: "Watford",
    outcode: "WD17",
    councilTaxBandDGbp: 2295,
    parkWalkMins: 5,
    supermarketWalkMins: 4,
    gymWalkMins: 5,
    gigabitPct: 88,
    no2Ugm3: 17.4,
    pm25Ugm3: 8.8,
  },
  tottenham_hale: {
    boroughName: "Haringey",
    outcode: "N17",
    councilTaxBandDGbp: 2174,
    parkWalkMins: 4,
    supermarketWalkMins: 3,
    gymWalkMins: 5,
    gigabitPct: 92,
    no2Ugm3: 22.1,
    pm25Ugm3: 9.9,
  },
  walthamstow_central: {
    boroughName: "Waltham Forest",
    outcode: "E17",
    councilTaxBandDGbp: 2248,
    parkWalkMins: 5,
    supermarketWalkMins: 3,
    gymWalkMins: 4,
    gigabitPct: 91,
    no2Ugm3: 20.6,
    pm25Ugm3: 9.6,
  },
  enfield_town: {
    boroughName: "Enfield",
    outcode: "EN2",
    councilTaxBandDGbp: 2165,
    parkWalkMins: 4,
    supermarketWalkMins: 4,
    gymWalkMins: 6,
    gigabitPct: 85,
    no2Ugm3: 17.9,
    pm25Ugm3: 9.0,
  },
  hackney_central: {
    boroughName: "Hackney",
    outcode: "E8",
    councilTaxBandDGbp: 1980,
    parkWalkMins: 4,
    supermarketWalkMins: 3,
    gymWalkMins: 4,
    hospitalWalkMins: 15,
    gigabitPct: 93,
    no2Ugm3: 23.4,
    pm25Ugm3: 10.2,
  },
  dalston_junction: {
    boroughName: "Hackney",
    outcode: "E8",
    councilTaxBandDGbp: 1980,
    parkWalkMins: 6,
    supermarketWalkMins: 2,
    gymWalkMins: 3,
    gigabitPct: 93,
    no2Ugm3: 24.8,
    pm25Ugm3: 10.4,
  },
  canada_water: {
    boroughName: "Southwark",
    outcode: "SE16",
    councilTaxBandDGbp: 1870,
    parkWalkMins: 4,
    supermarketWalkMins: 3,
    gymWalkMins: 4,
    gigabitPct: 95,
    no2Ugm3: 23.1,
    pm25Ugm3: 10.1,
  },
  greenwich: {
    boroughName: "Greenwich",
    outcode: "SE10",
    councilTaxBandDGbp: 2056,
    parkWalkMins: 4,
    supermarketWalkMins: 3,
    gymWalkMins: 5,
    gigabitPct: 91,
    no2Ugm3: 21.4,
    pm25Ugm3: 9.7,
  },
  woolwich: {
    boroughName: "Greenwich",
    outcode: "SE18",
    councilTaxBandDGbp: 2056,
    parkWalkMins: 5,
    supermarketWalkMins: 3,
    gymWalkMins: 5,
    gigabitPct: 92,
    no2Ugm3: 20.8,
    pm25Ugm3: 9.6,
  },
  abbey_wood: {
    boroughName: "Greenwich",
    outcode: "SE2",
    councilTaxBandDGbp: 2056,
    parkWalkMins: 4,
    supermarketWalkMins: 5,
    gymWalkMins: 7,
    gigabitPct: 87,
    no2Ugm3: 18.6,
    pm25Ugm3: 9.2,
  },
  ilford: {
    boroughName: "Redbridge",
    outcode: "IG1",
    councilTaxBandDGbp: 2176,
    parkWalkMins: 5,
    supermarketWalkMins: 3,
    gymWalkMins: 4,
    gigabitPct: 89,
    no2Ugm3: 21.5,
    pm25Ugm3: 9.8,
  },
  romford: {
    boroughName: "Havering",
    outcode: "RM1",
    councilTaxBandDGbp: 2315,
    parkWalkMins: 6,
    supermarketWalkMins: 4,
    gymWalkMins: 5,
    gigabitPct: 86,
    no2Ugm3: 18.9,
    pm25Ugm3: 9.3,
  },
  barking: {
    boroughName: "Barking and Dagenham",
    outcode: "IG11",
    councilTaxBandDGbp: 2095,
    parkWalkMins: 5,
    supermarketWalkMins: 3,
    gymWalkMins: 5,
    gigabitPct: 90,
    no2Ugm3: 21.8,
    pm25Ugm3: 9.9,
  },
  shenfield: {
    boroughName: "Brentwood",
    outcode: "CM15",
    councilTaxBandDGbp: 2235,
    parkWalkMins: 6,
    supermarketWalkMins: 5,
    gymWalkMins: 8,
    gigabitPct: 81,
    no2Ugm3: 14.2,
    pm25Ugm3: 8.1,
  },
  clapham_junction: {
    boroughName: "Wandsworth",
    outcode: "SW11",
    councilTaxBandDGbp: 1015,
    parkWalkMins: 4,
    supermarketWalkMins: 2,
    gymWalkMins: 3,
    gigabitPct: 92,
    no2Ugm3: 22.6,
    pm25Ugm3: 9.9,
  },
  brixton: {
    boroughName: "Lambeth",
    outcode: "SW9",
    councilTaxBandDGbp: 1996,
    parkWalkMins: 5,
    supermarketWalkMins: 2,
    gymWalkMins: 3,
    gigabitPct: 93,
    no2Ugm3: 24.1,
    pm25Ugm3: 10.3,
  },
  balham: {
    boroughName: "Wandsworth",
    outcode: "SW12",
    councilTaxBandDGbp: 1015,
    parkWalkMins: 4,
    supermarketWalkMins: 3,
    gymWalkMins: 4,
    gigabitPct: 90,
    no2Ugm3: 20.4,
    pm25Ugm3: 9.5,
  },
  tooting_broadway: {
    boroughName: "Wandsworth",
    outcode: "SW17",
    councilTaxBandDGbp: 1015,
    parkWalkMins: 6,
    supermarketWalkMins: 2,
    gymWalkMins: 4,
    hospitalWalkMins: 8,
    gigabitPct: 89,
    no2Ugm3: 21.1,
    pm25Ugm3: 9.6,
  },
  wimbledon: {
    boroughName: "Merton",
    outcode: "SW19",
    councilTaxBandDGbp: 2084,
    parkWalkMins: 4,
    supermarketWalkMins: 3,
    gymWalkMins: 4,
    gigabitPct: 88,
    no2Ugm3: 18.7,
    pm25Ugm3: 9.1,
  },
  peckham_rye: {
    boroughName: "Southwark",
    outcode: "SE15",
    councilTaxBandDGbp: 1870,
    parkWalkMins: 4,
    supermarketWalkMins: 3,
    gymWalkMins: 5,
    gigabitPct: 92,
    no2Ugm3: 22.3,
    pm25Ugm3: 9.9,
  },
  lewisham: {
    boroughName: "Lewisham",
    outcode: "SE13",
    councilTaxBandDGbp: 2162,
    parkWalkMins: 5,
    supermarketWalkMins: 3,
    gymWalkMins: 4,
    hospitalWalkMins: 12,
    gigabitPct: 91,
    no2Ugm3: 22.9,
    pm25Ugm3: 10.0,
  },
  east_croydon: {
    boroughName: "Croydon",
    outcode: "CR0",
    councilTaxBandDGbp: 2480,
    parkWalkMins: 6,
    supermarketWalkMins: 3,
    gymWalkMins: 4,
    gigabitPct: 90,
    no2Ugm3: 20.5,
    pm25Ugm3: 9.4,
  },
  bromley_south: {
    boroughName: "Bromley",
    outcode: "BR1",
    councilTaxBandDGbp: 2045,
    parkWalkMins: 4,
    supermarketWalkMins: 4,
    gymWalkMins: 5,
    gigabitPct: 87,
    no2Ugm3: 17.6,
    pm25Ugm3: 8.9,
  },
  surbiton: {
    boroughName: "Kingston upon Thames",
    outcode: "KT6",
    councilTaxBandDGbp: 2450,
    parkWalkMins: 5,
    supermarketWalkMins: 3,
    gymWalkMins: 5,
    gigabitPct: 86,
    no2Ugm3: 17.1,
    pm25Ugm3: 8.8,
  },
  guildford: {
    boroughName: "Guildford",
    outcode: "GU1",
    councilTaxBandDGbp: 2340,
    parkWalkMins: 4,
    supermarketWalkMins: 4,
    gymWalkMins: 5,
    gigabitPct: 84,
    no2Ugm3: 14.8,
    pm25Ugm3: 8.1,
  },
  sevenoaks: {
    boroughName: "Sevenoaks",
    outcode: "TN13",
    councilTaxBandDGbp: 2310,
    parkWalkMins: 4,
    supermarketWalkMins: 5,
    gymWalkMins: 7,
    gigabitPct: 80,
    no2Ugm3: 13.6,
    pm25Ugm3: 7.9,
  },
  hammersmith: {
    boroughName: "Hammersmith and Fulham",
    outcode: "W6",
    councilTaxBandDGbp: 1452,
    parkWalkMins: 4,
    supermarketWalkMins: 2,
    gymWalkMins: 3,
    hospitalWalkMins: 10,
    gigabitPct: 93,
    no2Ugm3: 24.4,
    pm25Ugm3: 10.3,
  },
  shepherds_bush: {
    boroughName: "Hammersmith and Fulham",
    outcode: "W12",
    councilTaxBandDGbp: 1452,
    parkWalkMins: 5,
    supermarketWalkMins: 2,
    gymWalkMins: 3,
    gigabitPct: 92,
    no2Ugm3: 24.9,
    pm25Ugm3: 10.4,
  },
  ealing_broadway: {
    boroughName: "Ealing",
    outcode: "W5",
    councilTaxBandDGbp: 1968,
    parkWalkMins: 3,
    supermarketWalkMins: 3,
    gymWalkMins: 4,
    gigabitPct: 89,
    no2Ugm3: 20.1,
    pm25Ugm3: 9.4,
  },
  richmond: {
    boroughName: "Richmond upon Thames",
    outcode: "TW9",
    councilTaxBandDGbp: 2334,
    parkWalkMins: 3,
    supermarketWalkMins: 3,
    gymWalkMins: 5,
    gigabitPct: 87,
    no2Ugm3: 17.8,
    pm25Ugm3: 8.9,
  },
  twickenham: {
    boroughName: "Richmond upon Thames",
    outcode: "TW1",
    councilTaxBandDGbp: 2334,
    parkWalkMins: 4,
    supermarketWalkMins: 4,
    gymWalkMins: 6,
    gigabitPct: 86,
    no2Ugm3: 17.2,
    pm25Ugm3: 8.8,
  },
  harrow_on_the_hill: {
    boroughName: "Harrow",
    outcode: "HA1",
    councilTaxBandDGbp: 2336,
    parkWalkMins: 5,
    supermarketWalkMins: 3,
    gymWalkMins: 5,
    gigabitPct: 87,
    no2Ugm3: 18.4,
    pm25Ugm3: 9.1,
  },
  slough: {
    boroughName: "Slough",
    outcode: "SL1",
    councilTaxBandDGbp: 2240,
    parkWalkMins: 6,
    supermarketWalkMins: 4,
    gymWalkMins: 5,
    gigabitPct: 88,
    no2Ugm3: 19.6,
    pm25Ugm3: 9.3,
  },
  maidenhead: {
    boroughName: "Windsor and Maidenhead",
    outcode: "SL6",
    councilTaxBandDGbp: 1890,
    parkWalkMins: 5,
    supermarketWalkMins: 4,
    gymWalkMins: 6,
    gigabitPct: 85,
    no2Ugm3: 15.8,
    pm25Ugm3: 8.4,
  },
  reading: {
    boroughName: "Reading",
    outcode: "RG1",
    councilTaxBandDGbp: 2390,
    parkWalkMins: 5,
    supermarketWalkMins: 3,
    gymWalkMins: 4,
    gigabitPct: 90,
    no2Ugm3: 16.9,
    pm25Ugm3: 8.6,
  },
};

const LINES: Readonly<Record<string, LineProfile>> = {
  great_northern: {
    id: "great_northern",
    name: "Great Northern",
    operator: "Govia Thameslink Railway",
    mode: "national_rail",
    scheduledWaitMins: 6,
    p50DelayMins: 4,
    p90DelayMins: 18,
    p50Stretch: 0.04,
    p90Stretch: 0.12,
    cancelRatePct: 8.2,
    satLateWaitMins: 22,
    satLateExtraMins: 16,
    satLateStretch: 0.18,
  },
  thameslink: {
    id: "thameslink",
    name: "Thameslink",
    operator: "Govia Thameslink Railway",
    mode: "national_rail",
    scheduledWaitMins: 5,
    p50DelayMins: 3,
    p90DelayMins: 13,
    p50Stretch: 0.03,
    p90Stretch: 0.1,
    cancelRatePct: 5.4,
    satLateWaitMins: 14,
    satLateExtraMins: 9,
    satLateStretch: 0.1,
  },
  swr: {
    id: "swr",
    name: "South Western Railway",
    operator: "South Western Railway",
    mode: "national_rail",
    scheduledWaitMins: 5,
    p50DelayMins: 3,
    p90DelayMins: 12,
    p50Stretch: 0.03,
    p90Stretch: 0.09,
    cancelRatePct: 4.8,
    satLateWaitMins: 18,
    satLateExtraMins: 13,
    satLateStretch: 0.12,
  },
  southern: {
    id: "southern",
    name: "Southern",
    operator: "Govia Thameslink Railway",
    mode: "national_rail",
    scheduledWaitMins: 6,
    p50DelayMins: 4,
    p90DelayMins: 15,
    p50Stretch: 0.04,
    p90Stretch: 0.11,
    cancelRatePct: 6.1,
    satLateWaitMins: 20,
    satLateExtraMins: 15,
    satLateStretch: 0.14,
  },
  southeastern: {
    id: "southeastern",
    name: "Southeastern",
    operator: "Southeastern",
    mode: "national_rail",
    scheduledWaitMins: 6,
    p50DelayMins: 2,
    p90DelayMins: 11,
    p50Stretch: 0.03,
    p90Stretch: 0.08,
    cancelRatePct: 4.2,
    satLateWaitMins: 18,
    satLateExtraMins: 12,
    satLateStretch: 0.12,
  },
  gwr: {
    id: "gwr",
    name: "Great Western Railway",
    operator: "Great Western Railway",
    mode: "national_rail",
    scheduledWaitMins: 6,
    p50DelayMins: 3,
    p90DelayMins: 12,
    p50Stretch: 0.03,
    p90Stretch: 0.1,
    cancelRatePct: 4.5,
    satLateWaitMins: 21,
    satLateExtraMins: 16,
    satLateStretch: 0.15,
  },
  greater_anglia: {
    id: "greater_anglia",
    name: "Greater Anglia",
    operator: "Greater Anglia",
    mode: "national_rail",
    scheduledWaitMins: 5,
    p50DelayMins: 2,
    p90DelayMins: 8,
    p50Stretch: 0.02,
    p90Stretch: 0.07,
    cancelRatePct: 3.1,
    satLateWaitMins: 16,
    satLateExtraMins: 10,
    satLateStretch: 0.1,
  },
  lnr: {
    id: "lnr",
    name: "London Northwestern",
    operator: "West Midlands Trains",
    mode: "national_rail",
    scheduledWaitMins: 6,
    p50DelayMins: 3,
    p90DelayMins: 14,
    p50Stretch: 0.04,
    p90Stretch: 0.11,
    cancelRatePct: 5.8,
    satLateWaitMins: 20,
    satLateExtraMins: 14,
    satLateStretch: 0.15,
  },
  c2c: {
    id: "c2c",
    name: "c2c",
    operator: "Trenitalia c2c",
    mode: "national_rail",
    scheduledWaitMins: 5,
    p50DelayMins: 1,
    p90DelayMins: 7,
    p50Stretch: 0.02,
    p90Stretch: 0.06,
    cancelRatePct: 2.4,
    satLateWaitMins: 14,
    satLateExtraMins: 8,
    satLateStretch: 0.09,
  },
  elizabeth: {
    id: "elizabeth",
    name: "Elizabeth line",
    operator: "TfL",
    mode: "elizabeth",
    scheduledWaitMins: 3,
    p50DelayMins: 2,
    p90DelayMins: 8,
    p50Stretch: 0.02,
    p90Stretch: 0.08,
    cancelRatePct: 2.9,
    satLateWaitMins: 11,
    satLateExtraMins: 6,
    satLateStretch: 0.08,
  },
  victoria: {
    id: "victoria",
    name: "Victoria line",
    operator: "London Underground",
    mode: "tube",
    scheduledWaitMins: 2,
    p50DelayMins: 1,
    p90DelayMins: 4,
    p50Stretch: 0.01,
    p90Stretch: 0.04,
    cancelRatePct: 1.1,
    satLateWaitMins: 5,
    satLateExtraMins: 2,
    satLateStretch: 0.04,
  },
  jubilee: {
    id: "jubilee",
    name: "Jubilee line",
    operator: "London Underground",
    mode: "tube",
    scheduledWaitMins: 2,
    p50DelayMins: 1,
    p90DelayMins: 5,
    p50Stretch: 0.02,
    p90Stretch: 0.05,
    cancelRatePct: 1.6,
    satLateWaitMins: 6,
    satLateExtraMins: 2,
    satLateStretch: 0.04,
  },
  northern: {
    id: "northern",
    name: "Northern line",
    operator: "London Underground",
    mode: "tube",
    scheduledWaitMins: 3,
    p50DelayMins: 2,
    p90DelayMins: 6,
    p50Stretch: 0.02,
    p90Stretch: 0.06,
    cancelRatePct: 2.1,
    satLateWaitMins: 6,
    satLateExtraMins: 3,
    satLateStretch: 0.05,
  },
  central: {
    id: "central",
    name: "Central line",
    operator: "London Underground",
    mode: "tube",
    scheduledWaitMins: 3,
    p50DelayMins: 2,
    p90DelayMins: 8,
    p50Stretch: 0.03,
    p90Stretch: 0.08,
    cancelRatePct: 3.0,
    satLateWaitMins: 7,
    satLateExtraMins: 4,
    satLateStretch: 0.06,
  },
  piccadilly: {
    id: "piccadilly",
    name: "Piccadilly line",
    operator: "London Underground",
    mode: "tube",
    scheduledWaitMins: 3,
    p50DelayMins: 2,
    p90DelayMins: 7,
    p50Stretch: 0.02,
    p90Stretch: 0.07,
    cancelRatePct: 2.5,
    satLateWaitMins: 7,
    satLateExtraMins: 3,
    satLateStretch: 0.05,
  },
  district: {
    id: "district",
    name: "District line",
    operator: "London Underground",
    mode: "tube",
    scheduledWaitMins: 4,
    p50DelayMins: 2,
    p90DelayMins: 9,
    p50Stretch: 0.03,
    p90Stretch: 0.09,
    cancelRatePct: 2.8,
    satLateWaitMins: 14,
    satLateExtraMins: 9,
    satLateStretch: 0.1,
  },
  metropolitan: {
    id: "metropolitan",
    name: "Metropolitan line",
    operator: "London Underground",
    mode: "tube",
    scheduledWaitMins: 4,
    p50DelayMins: 2,
    p90DelayMins: 8,
    p50Stretch: 0.02,
    p90Stretch: 0.08,
    cancelRatePct: 2.6,
    satLateWaitMins: 15,
    satLateExtraMins: 10,
    satLateStretch: 0.1,
  },
  circle_hc: {
    id: "circle_hc",
    name: "Circle & H&C lines",
    operator: "London Underground",
    mode: "tube",
    scheduledWaitMins: 4,
    p50DelayMins: 2,
    p90DelayMins: 8,
    p50Stretch: 0.03,
    p90Stretch: 0.08,
    cancelRatePct: 2.7,
    satLateWaitMins: 13,
    satLateExtraMins: 8,
    satLateStretch: 0.09,
  },
  dlr: {
    id: "dlr",
    name: "DLR",
    operator: "TfL",
    mode: "dlr",
    scheduledWaitMins: 3,
    p50DelayMins: 1,
    p90DelayMins: 5,
    p50Stretch: 0.01,
    p90Stretch: 0.05,
    cancelRatePct: 1.4,
    satLateWaitMins: 10,
    satLateExtraMins: 6,
    satLateStretch: 0.07,
  },
  overground_windrush: {
    id: "overground_windrush",
    name: "Windrush line",
    operator: "London Overground",
    mode: "overground",
    scheduledWaitMins: 4,
    p50DelayMins: 2,
    p90DelayMins: 7,
    p50Stretch: 0.02,
    p90Stretch: 0.06,
    cancelRatePct: 2.2,
    satLateWaitMins: 8,
    satLateExtraMins: 4,
    satLateStretch: 0.06,
  },
  overground_mildmay: {
    id: "overground_mildmay",
    name: "Mildmay line",
    operator: "London Overground",
    mode: "overground",
    scheduledWaitMins: 4,
    p50DelayMins: 2,
    p90DelayMins: 8,
    p50Stretch: 0.03,
    p90Stretch: 0.07,
    cancelRatePct: 2.9,
    satLateWaitMins: 14,
    satLateExtraMins: 9,
    satLateStretch: 0.1,
  },
  overground_weaver: {
    id: "overground_weaver",
    name: "Weaver line",
    operator: "London Overground",
    mode: "overground",
    scheduledWaitMins: 5,
    p50DelayMins: 2,
    p90DelayMins: 8,
    p50Stretch: 0.03,
    p90Stretch: 0.08,
    cancelRatePct: 3.1,
    satLateWaitMins: 15,
    satLateExtraMins: 10,
    satLateStretch: 0.1,
  },
};

const STATIONS: readonly StationDef[] = [
  // Major office areas
  {
    id: "kings_cross",
    name: "King's Cross St Pancras",
    lng: -0.1238,
    lat: 51.5308,
    baseRentGbp: 2780,
    basePriceKGbp: 760,
    catchmentRings: 3,
  },
  {
    id: "bank",
    name: "Bank / Monument",
    lng: -0.0886,
    lat: 51.5133,
    baseRentGbp: 2950,
    basePriceKGbp: 850,
    catchmentRings: 3,
  },
  {
    id: "canary_wharf",
    name: "Canary Wharf",
    lng: -0.0195,
    lat: 51.5035,
    baseRentGbp: 2480,
    basePriceKGbp: 615,
    catchmentRings: 3,
  },
  {
    id: "paddington",
    name: "Paddington",
    lng: -0.1759,
    lat: 51.5154,
    baseRentGbp: 2920,
    basePriceKGbp: 870,
    catchmentRings: 3,
  },
  {
    id: "victoria",
    name: "Victoria",
    lng: -0.1448,
    lat: 51.4965,
    baseRentGbp: 3060,
    basePriceKGbp: 940,
    catchmentRings: 3,
  },
  {
    id: "old_street",
    name: "Old Street",
    lng: -0.0873,
    lat: 51.5263,
    baseRentGbp: 2660,
    basePriceKGbp: 720,
    catchmentRings: 3,
  },
  {
    id: "stratford",
    name: "Stratford",
    lng: -0.0042,
    lat: 51.5416,
    baseRentGbp: 1960,
    basePriceKGbp: 485,
    catchmentRings: 3,
  },

  // Central interchanges
  {
    id: "farringdon",
    name: "Farringdon",
    lng: -0.1053,
    lat: 51.5203,
    baseRentGbp: 2860,
    basePriceKGbp: 820,
    catchmentRings: 2,
  },
  {
    id: "liverpool_street",
    name: "Liverpool Street",
    lng: -0.0823,
    lat: 51.5178,
    baseRentGbp: 2820,
    basePriceKGbp: 810,
    catchmentRings: 2,
  },
  {
    id: "waterloo",
    name: "Waterloo",
    lng: -0.1143,
    lat: 51.5036,
    baseRentGbp: 2720,
    basePriceKGbp: 760,
    catchmentRings: 3,
  },
  {
    id: "london_bridge",
    name: "London Bridge",
    lng: -0.0864,
    lat: 51.5052,
    baseRentGbp: 2680,
    basePriceKGbp: 740,
    catchmentRings: 3,
  },
  {
    id: "euston",
    name: "Euston",
    lng: -0.1337,
    lat: 51.5282,
    baseRentGbp: 2710,
    basePriceKGbp: 750,
    catchmentRings: 2,
  },
  {
    id: "bond_street",
    name: "Bond Street",
    lng: -0.1494,
    lat: 51.5142,
    baseRentGbp: 3420,
    basePriceKGbp: 1180,
    catchmentRings: 2,
  },
  {
    id: "oxford_circus",
    name: "Oxford Circus",
    lng: -0.1415,
    lat: 51.5152,
    baseRentGbp: 3360,
    basePriceKGbp: 1150,
    catchmentRings: 2,
  },
  {
    id: "tottenham_court_road",
    name: "Tottenham Court Road",
    lng: -0.131,
    lat: 51.5165,
    baseRentGbp: 3180,
    basePriceKGbp: 1040,
    catchmentRings: 2,
  },
  {
    id: "green_park",
    name: "Green Park",
    lng: -0.1428,
    lat: 51.5067,
    baseRentGbp: 3480,
    basePriceKGbp: 1220,
    catchmentRings: 2,
  },
  {
    id: "whitechapel",
    name: "Whitechapel",
    lng: -0.0612,
    lat: 51.5194,
    baseRentGbp: 2260,
    basePriceKGbp: 560,
    catchmentRings: 3,
  },

  // North London and Hertfordshire commuter belt
  {
    id: "finsbury_park",
    name: "Finsbury Park",
    lng: -0.1065,
    lat: 51.5642,
    baseRentGbp: 2060,
    basePriceKGbp: 570,
    catchmentRings: 3,
  },
  {
    id: "highbury_islington",
    name: "Highbury & Islington",
    lng: -0.1038,
    lat: 51.546,
    baseRentGbp: 2440,
    basePriceKGbp: 695,
    catchmentRings: 3,
  },
  {
    id: "camden_town",
    name: "Camden Town",
    lng: -0.1426,
    lat: 51.5392,
    baseRentGbp: 2510,
    basePriceKGbp: 730,
    catchmentRings: 3,
  },
  {
    id: "west_hampstead",
    name: "West Hampstead",
    lng: -0.1908,
    lat: 51.5469,
    baseRentGbp: 2310,
    basePriceKGbp: 685,
    catchmentRings: 3,
  },
  {
    id: "finchley_central",
    name: "Finchley Central",
    lng: -0.1932,
    lat: 51.6012,
    baseRentGbp: 1860,
    basePriceKGbp: 550,
    catchmentRings: 3,
  },
  {
    id: "high_barnet",
    name: "High Barnet",
    lng: -0.1943,
    lat: 51.6503,
    baseRentGbp: 1680,
    basePriceKGbp: 510,
    catchmentRings: 3,
  },
  {
    id: "potters_bar",
    name: "Potters Bar",
    lng: -0.192,
    lat: 51.6982,
    baseRentGbp: 1520,
    basePriceKGbp: 475,
    catchmentRings: 3,
  },
  {
    id: "hatfield",
    name: "Hatfield",
    lng: -0.2165,
    lat: 51.764,
    baseRentGbp: 1320,
    basePriceKGbp: 365,
    catchmentRings: 3,
  },
  {
    id: "welwyn_garden_city",
    name: "Welwyn Garden City",
    lng: -0.2063,
    lat: 51.8016,
    baseRentGbp: 1420,
    basePriceKGbp: 415,
    catchmentRings: 3,
  },
  {
    id: "st_albans",
    name: "St Albans City",
    lng: -0.3266,
    lat: 51.7501,
    baseRentGbp: 1690,
    basePriceKGbp: 545,
    catchmentRings: 3,
  },
  {
    id: "watford_junction",
    name: "Watford Junction",
    lng: -0.3963,
    lat: 51.6635,
    baseRentGbp: 1490,
    basePriceKGbp: 430,
    catchmentRings: 3,
  },
  {
    id: "tottenham_hale",
    name: "Tottenham Hale",
    lng: -0.0594,
    lat: 51.5882,
    baseRentGbp: 1820,
    basePriceKGbp: 455,
    catchmentRings: 3,
  },
  {
    id: "walthamstow_central",
    name: "Walthamstow Central",
    lng: -0.0195,
    lat: 51.583,
    baseRentGbp: 1790,
    basePriceKGbp: 490,
    catchmentRings: 3,
  },
  {
    id: "enfield_town",
    name: "Enfield Town",
    lng: -0.0793,
    lat: 51.6515,
    baseRentGbp: 1560,
    basePriceKGbp: 450,
    catchmentRings: 3,
  },

  // East London and Essex
  {
    id: "hackney_central",
    name: "Hackney Central",
    lng: -0.0558,
    lat: 51.5471,
    baseRentGbp: 2220,
    basePriceKGbp: 595,
    catchmentRings: 3,
  },
  {
    id: "dalston_junction",
    name: "Dalston Junction",
    lng: -0.0751,
    lat: 51.5461,
    baseRentGbp: 2300,
    basePriceKGbp: 605,
    catchmentRings: 3,
  },
  {
    id: "canada_water",
    name: "Canada Water",
    lng: -0.0502,
    lat: 51.4982,
    baseRentGbp: 2250,
    basePriceKGbp: 570,
    catchmentRings: 3,
  },
  {
    id: "greenwich",
    name: "Greenwich",
    lng: -0.0149,
    lat: 51.4781,
    baseRentGbp: 1920,
    basePriceKGbp: 520,
    catchmentRings: 3,
  },
  {
    id: "woolwich",
    name: "Woolwich",
    lng: 0.0718,
    lat: 51.4916,
    baseRentGbp: 1650,
    basePriceKGbp: 410,
    catchmentRings: 3,
  },
  {
    id: "abbey_wood",
    name: "Abbey Wood",
    lng: 0.1204,
    lat: 51.4908,
    baseRentGbp: 1450,
    basePriceKGbp: 365,
    catchmentRings: 3,
  },
  {
    id: "ilford",
    name: "Ilford",
    lng: 0.0697,
    lat: 51.559,
    baseRentGbp: 1540,
    basePriceKGbp: 415,
    catchmentRings: 3,
  },
  {
    id: "romford",
    name: "Romford",
    lng: 0.1831,
    lat: 51.5748,
    baseRentGbp: 1410,
    basePriceKGbp: 395,
    catchmentRings: 3,
  },
  {
    id: "barking",
    name: "Barking",
    lng: 0.0809,
    lat: 51.5396,
    baseRentGbp: 1460,
    basePriceKGbp: 360,
    catchmentRings: 3,
  },
  {
    id: "shenfield",
    name: "Shenfield",
    lng: 0.3299,
    lat: 51.6309,
    baseRentGbp: 1550,
    basePriceKGbp: 530,
    catchmentRings: 3,
  },

  // South London, Surrey, and Kent
  {
    id: "clapham_junction",
    name: "Clapham Junction",
    lng: -0.1703,
    lat: 51.4641,
    baseRentGbp: 2220,
    basePriceKGbp: 640,
    catchmentRings: 3,
  },
  {
    id: "brixton",
    name: "Brixton",
    lng: -0.1145,
    lat: 51.4627,
    baseRentGbp: 2080,
    basePriceKGbp: 565,
    catchmentRings: 3,
  },
  {
    id: "balham",
    name: "Balham",
    lng: -0.1526,
    lat: 51.4432,
    baseRentGbp: 2100,
    basePriceKGbp: 635,
    catchmentRings: 3,
  },
  {
    id: "tooting_broadway",
    name: "Tooting Broadway",
    lng: -0.168,
    lat: 51.4275,
    baseRentGbp: 1860,
    basePriceKGbp: 540,
    catchmentRings: 3,
  },
  {
    id: "wimbledon",
    name: "Wimbledon",
    lng: -0.2064,
    lat: 51.4214,
    baseRentGbp: 2120,
    basePriceKGbp: 685,
    catchmentRings: 3,
  },
  {
    id: "peckham_rye",
    name: "Peckham Rye",
    lng: -0.0691,
    lat: 51.47,
    baseRentGbp: 1980,
    basePriceKGbp: 545,
    catchmentRings: 3,
  },
  {
    id: "lewisham",
    name: "Lewisham",
    lng: -0.0142,
    lat: 51.4657,
    baseRentGbp: 1720,
    basePriceKGbp: 450,
    catchmentRings: 3,
  },
  {
    id: "east_croydon",
    name: "East Croydon",
    lng: -0.0924,
    lat: 51.3755,
    baseRentGbp: 1480,
    basePriceKGbp: 385,
    catchmentRings: 3,
  },
  {
    id: "bromley_south",
    name: "Bromley South",
    lng: 0.0174,
    lat: 51.4,
    baseRentGbp: 1580,
    basePriceKGbp: 475,
    catchmentRings: 3,
  },
  {
    id: "surbiton",
    name: "Surbiton",
    lng: -0.3042,
    lat: 51.3926,
    baseRentGbp: 1680,
    basePriceKGbp: 515,
    catchmentRings: 3,
  },
  {
    id: "guildford",
    name: "Guildford",
    lng: -0.5805,
    lat: 51.2371,
    baseRentGbp: 1560,
    basePriceKGbp: 495,
    catchmentRings: 3,
  },
  {
    id: "sevenoaks",
    name: "Sevenoaks",
    lng: 0.1819,
    lat: 51.277,
    baseRentGbp: 1620,
    basePriceKGbp: 565,
    catchmentRings: 3,
  },

  // West London and Berkshire
  {
    id: "hammersmith",
    name: "Hammersmith",
    lng: -0.2239,
    lat: 51.4927,
    baseRentGbp: 2320,
    basePriceKGbp: 720,
    catchmentRings: 3,
  },
  {
    id: "shepherds_bush",
    name: "Shepherd's Bush",
    lng: -0.2187,
    lat: 51.5046,
    baseRentGbp: 2250,
    basePriceKGbp: 690,
    catchmentRings: 3,
  },
  {
    id: "ealing_broadway",
    name: "Ealing Broadway",
    lng: -0.3017,
    lat: 51.515,
    baseRentGbp: 1960,
    basePriceKGbp: 610,
    catchmentRings: 3,
  },
  {
    id: "richmond",
    name: "Richmond",
    lng: -0.3013,
    lat: 51.4632,
    baseRentGbp: 2360,
    basePriceKGbp: 770,
    catchmentRings: 3,
  },
  {
    id: "twickenham",
    name: "Twickenham",
    lng: -0.3296,
    lat: 51.4503,
    baseRentGbp: 1880,
    basePriceKGbp: 590,
    catchmentRings: 3,
  },
  {
    id: "harrow_on_the_hill",
    name: "Harrow-on-the-Hill",
    lng: -0.337,
    lat: 51.5793,
    baseRentGbp: 1660,
    basePriceKGbp: 495,
    catchmentRings: 3,
  },
  {
    id: "slough",
    name: "Slough",
    lng: -0.5916,
    lat: 51.5117,
    baseRentGbp: 1390,
    basePriceKGbp: 365,
    catchmentRings: 3,
  },
  {
    id: "maidenhead",
    name: "Maidenhead",
    lng: -0.7224,
    lat: 51.5186,
    baseRentGbp: 1460,
    basePriceKGbp: 455,
    catchmentRings: 3,
  },
  {
    id: "reading",
    name: "Reading",
    lng: -0.9718,
    lat: 51.4587,
    baseRentGbp: 1440,
    basePriceKGbp: 380,
    catchmentRings: 3,
  },
];

const EDGES: readonly EdgeDef[] = [
  // Great Northern (Hertfordshire -> Finsbury Park -> King's Cross / Old Street)
  {
    from: "welwyn_garden_city",
    to: "hatfield",
    lineId: "great_northern",
    scheduledMins: 5,
  },
  {
    from: "hatfield",
    to: "potters_bar",
    lineId: "great_northern",
    scheduledMins: 7,
  },
  {
    from: "potters_bar",
    to: "finsbury_park",
    lineId: "great_northern",
    scheduledMins: 12,
  },
  {
    from: "finsbury_park",
    to: "kings_cross",
    lineId: "great_northern",
    scheduledMins: 5,
  },
  {
    from: "finsbury_park",
    to: "highbury_islington",
    lineId: "great_northern",
    scheduledMins: 4,
  },
  {
    from: "highbury_islington",
    to: "old_street",
    lineId: "great_northern",
    scheduledMins: 5,
  },

  // Thameslink (St Albans -> West Hampstead -> King's Cross -> Farringdon -> London Bridge -> East Croydon)
  {
    from: "st_albans",
    to: "west_hampstead",
    lineId: "thameslink",
    scheduledMins: 14,
  },
  {
    from: "west_hampstead",
    to: "kings_cross",
    lineId: "thameslink",
    scheduledMins: 8,
  },
  {
    from: "kings_cross",
    to: "farringdon",
    lineId: "thameslink",
    scheduledMins: 4,
  },
  {
    from: "farringdon",
    to: "london_bridge",
    lineId: "thameslink",
    scheduledMins: 7,
  },
  {
    from: "london_bridge",
    to: "east_croydon",
    lineId: "thameslink",
    scheduledMins: 15,
  },
  {
    from: "london_bridge",
    to: "greenwich",
    lineId: "thameslink",
    scheduledMins: 8,
  },
  {
    from: "greenwich",
    to: "woolwich",
    lineId: "thameslink",
    scheduledMins: 11,
  },

  // Victoria line (Night Tube)
  {
    from: "walthamstow_central",
    to: "tottenham_hale",
    lineId: "victoria",
    scheduledMins: 4,
  },
  {
    from: "tottenham_hale",
    to: "finsbury_park",
    lineId: "victoria",
    scheduledMins: 5,
  },
  {
    from: "finsbury_park",
    to: "highbury_islington",
    lineId: "victoria",
    scheduledMins: 3,
  },
  {
    from: "highbury_islington",
    to: "kings_cross",
    lineId: "victoria",
    scheduledMins: 3,
  },
  {
    from: "kings_cross",
    to: "euston",
    lineId: "victoria",
    scheduledMins: 2,
  },
  {
    from: "euston",
    to: "oxford_circus",
    lineId: "victoria",
    scheduledMins: 4,
  },
  {
    from: "oxford_circus",
    to: "green_park",
    lineId: "victoria",
    scheduledMins: 2,
  },
  {
    from: "green_park",
    to: "victoria",
    lineId: "victoria",
    scheduledMins: 2,
  },
  {
    from: "victoria",
    to: "brixton",
    lineId: "victoria",
    scheduledMins: 8,
  },

  // Northern line (Night Tube)
  {
    from: "high_barnet",
    to: "finchley_central",
    lineId: "northern",
    scheduledMins: 9,
  },
  {
    from: "finchley_central",
    to: "camden_town",
    lineId: "northern",
    scheduledMins: 13,
  },
  {
    from: "camden_town",
    to: "euston",
    lineId: "northern",
    scheduledMins: 4,
  },
  {
    from: "euston",
    to: "kings_cross",
    lineId: "northern",
    scheduledMins: 2,
  },
  {
    from: "kings_cross",
    to: "old_street",
    lineId: "northern",
    scheduledMins: 6,
  },
  {
    from: "old_street",
    to: "bank",
    lineId: "northern",
    scheduledMins: 4,
  },
  {
    from: "bank",
    to: "london_bridge",
    lineId: "northern",
    scheduledMins: 3,
  },
  {
    from: "london_bridge",
    to: "balham",
    lineId: "northern",
    scheduledMins: 15,
  },
  {
    from: "balham",
    to: "tooting_broadway",
    lineId: "northern",
    scheduledMins: 4,
  },
  {
    from: "camden_town",
    to: "tottenham_court_road",
    lineId: "northern",
    scheduledMins: 7,
  },
  {
    from: "tottenham_court_road",
    to: "waterloo",
    lineId: "northern",
    scheduledMins: 5,
  },

  // Jubilee line (Night Tube)
  {
    from: "west_hampstead",
    to: "bond_street",
    lineId: "jubilee",
    scheduledMins: 10,
  },
  {
    from: "bond_street",
    to: "green_park",
    lineId: "jubilee",
    scheduledMins: 2,
  },
  {
    from: "green_park",
    to: "waterloo",
    lineId: "jubilee",
    scheduledMins: 4,
  },
  {
    from: "waterloo",
    to: "london_bridge",
    lineId: "jubilee",
    scheduledMins: 4,
  },
  {
    from: "london_bridge",
    to: "canada_water",
    lineId: "jubilee",
    scheduledMins: 4,
  },
  {
    from: "canada_water",
    to: "canary_wharf",
    lineId: "jubilee",
    scheduledMins: 3,
  },
  {
    from: "canary_wharf",
    to: "stratford",
    lineId: "jubilee",
    scheduledMins: 10,
  },

  // Elizabeth line
  {
    from: "reading",
    to: "maidenhead",
    lineId: "elizabeth",
    scheduledMins: 13,
  },
  {
    from: "maidenhead",
    to: "slough",
    lineId: "elizabeth",
    scheduledMins: 7,
  },
  {
    from: "slough",
    to: "ealing_broadway",
    lineId: "elizabeth",
    scheduledMins: 19,
  },
  {
    from: "ealing_broadway",
    to: "paddington",
    lineId: "elizabeth",
    scheduledMins: 9,
  },
  {
    from: "paddington",
    to: "bond_street",
    lineId: "elizabeth",
    scheduledMins: 4,
  },
  {
    from: "bond_street",
    to: "tottenham_court_road",
    lineId: "elizabeth",
    scheduledMins: 2,
  },
  {
    from: "tottenham_court_road",
    to: "farringdon",
    lineId: "elizabeth",
    scheduledMins: 3,
  },
  {
    from: "farringdon",
    to: "liverpool_street",
    lineId: "elizabeth",
    scheduledMins: 3,
  },
  {
    from: "liverpool_street",
    to: "whitechapel",
    lineId: "elizabeth",
    scheduledMins: 3,
  },
  {
    from: "whitechapel",
    to: "canary_wharf",
    lineId: "elizabeth",
    scheduledMins: 4,
  },
  {
    from: "canary_wharf",
    to: "woolwich",
    lineId: "elizabeth",
    scheduledMins: 7,
  },
  {
    from: "woolwich",
    to: "abbey_wood",
    lineId: "elizabeth",
    scheduledMins: 4,
  },
  {
    from: "whitechapel",
    to: "stratford",
    lineId: "elizabeth",
    scheduledMins: 6,
  },
  {
    from: "stratford",
    to: "ilford",
    lineId: "elizabeth",
    scheduledMins: 8,
  },
  {
    from: "ilford",
    to: "romford",
    lineId: "elizabeth",
    scheduledMins: 10,
  },
  {
    from: "romford",
    to: "shenfield",
    lineId: "elizabeth",
    scheduledMins: 13,
  },

  // Central line (Night Tube)
  {
    from: "ealing_broadway",
    to: "shepherds_bush",
    lineId: "central",
    scheduledMins: 11,
  },
  {
    from: "shepherds_bush",
    to: "bond_street",
    lineId: "central",
    scheduledMins: 9,
  },
  {
    from: "bond_street",
    to: "oxford_circus",
    lineId: "central",
    scheduledMins: 2,
  },
  {
    from: "oxford_circus",
    to: "tottenham_court_road",
    lineId: "central",
    scheduledMins: 2,
  },
  {
    from: "tottenham_court_road",
    to: "bank",
    lineId: "central",
    scheduledMins: 7,
  },
  {
    from: "bank",
    to: "liverpool_street",
    lineId: "central",
    scheduledMins: 2,
  },
  {
    from: "liverpool_street",
    to: "stratford",
    lineId: "central",
    scheduledMins: 9,
  },

  // Piccadilly line (Night Tube)
  {
    from: "hammersmith",
    to: "green_park",
    lineId: "piccadilly",
    scheduledMins: 13,
  },
  {
    from: "green_park",
    to: "kings_cross",
    lineId: "piccadilly",
    scheduledMins: 10,
  },
  {
    from: "kings_cross",
    to: "finsbury_park",
    lineId: "piccadilly",
    scheduledMins: 8,
  },

  // District line
  {
    from: "richmond",
    to: "hammersmith",
    lineId: "district",
    scheduledMins: 14,
  },
  {
    from: "ealing_broadway",
    to: "hammersmith",
    lineId: "district",
    scheduledMins: 13,
  },
  {
    from: "wimbledon",
    to: "victoria",
    lineId: "district",
    scheduledMins: 24,
  },
  {
    from: "hammersmith",
    to: "victoria",
    lineId: "district",
    scheduledMins: 14,
  },
  {
    from: "victoria",
    to: "bank",
    lineId: "district",
    scheduledMins: 11,
  },
  {
    from: "bank",
    to: "whitechapel",
    lineId: "district",
    scheduledMins: 7,
  },
  {
    from: "whitechapel",
    to: "barking",
    lineId: "district",
    scheduledMins: 19,
  },

  // Circle & Hammersmith & City
  {
    from: "paddington",
    to: "kings_cross",
    lineId: "circle_hc",
    scheduledMins: 10,
  },
  {
    from: "paddington",
    to: "victoria",
    lineId: "circle_hc",
    scheduledMins: 16,
  },
  {
    from: "kings_cross",
    to: "farringdon",
    lineId: "circle_hc",
    scheduledMins: 4,
  },
  {
    from: "farringdon",
    to: "liverpool_street",
    lineId: "circle_hc",
    scheduledMins: 5,
  },

  // Metropolitan line
  {
    from: "harrow_on_the_hill",
    to: "kings_cross",
    lineId: "metropolitan",
    scheduledMins: 20,
  },
  {
    from: "harrow_on_the_hill",
    to: "watford_junction",
    lineId: "metropolitan",
    scheduledMins: 17,
  },

  // DLR
  {
    from: "bank",
    to: "canary_wharf",
    lineId: "dlr",
    scheduledMins: 11,
  },
  {
    from: "canary_wharf",
    to: "greenwich",
    lineId: "dlr",
    scheduledMins: 10,
  },
  {
    from: "greenwich",
    to: "lewisham",
    lineId: "dlr",
    scheduledMins: 5,
  },
  {
    from: "canary_wharf",
    to: "stratford",
    lineId: "dlr",
    scheduledMins: 14,
  },

  // Overground lines
  {
    from: "dalston_junction",
    to: "highbury_islington",
    lineId: "overground_windrush",
    scheduledMins: 5,
  },
  {
    from: "dalston_junction",
    to: "whitechapel",
    lineId: "overground_windrush",
    scheduledMins: 8,
  },
  {
    from: "whitechapel",
    to: "canada_water",
    lineId: "overground_windrush",
    scheduledMins: 6,
  },
  {
    from: "canada_water",
    to: "peckham_rye",
    lineId: "overground_windrush",
    scheduledMins: 7,
  },
  {
    from: "peckham_rye",
    to: "clapham_junction",
    lineId: "overground_windrush",
    scheduledMins: 13,
  },
  {
    from: "richmond",
    to: "shepherds_bush",
    lineId: "overground_mildmay",
    scheduledMins: 16,
  },
  {
    from: "shepherds_bush",
    to: "west_hampstead",
    lineId: "overground_mildmay",
    scheduledMins: 13,
  },
  {
    from: "west_hampstead",
    to: "highbury_islington",
    lineId: "overground_mildmay",
    scheduledMins: 15,
  },
  {
    from: "highbury_islington",
    to: "hackney_central",
    lineId: "overground_mildmay",
    scheduledMins: 7,
  },
  {
    from: "hackney_central",
    to: "stratford",
    lineId: "overground_mildmay",
    scheduledMins: 11,
  },
  {
    from: "enfield_town",
    to: "hackney_central",
    lineId: "overground_weaver",
    scheduledMins: 21,
  },
  {
    from: "walthamstow_central",
    to: "liverpool_street",
    lineId: "overground_weaver",
    scheduledMins: 18,
  },
  {
    from: "hackney_central",
    to: "liverpool_street",
    lineId: "overground_weaver",
    scheduledMins: 11,
  },

  // National Rail regional lines
  {
    from: "reading",
    to: "slough",
    lineId: "gwr",
    scheduledMins: 13,
  },
  {
    from: "slough",
    to: "paddington",
    lineId: "gwr",
    scheduledMins: 15,
  },
  {
    from: "guildford",
    to: "surbiton",
    lineId: "swr",
    scheduledMins: 19,
  },
  {
    from: "surbiton",
    to: "wimbledon",
    lineId: "swr",
    scheduledMins: 7,
  },
  {
    from: "wimbledon",
    to: "clapham_junction",
    lineId: "swr",
    scheduledMins: 7,
  },
  {
    from: "clapham_junction",
    to: "waterloo",
    lineId: "swr",
    scheduledMins: 9,
  },
  {
    from: "twickenham",
    to: "richmond",
    lineId: "swr",
    scheduledMins: 4,
  },
  {
    from: "richmond",
    to: "clapham_junction",
    lineId: "swr",
    scheduledMins: 10,
  },
  {
    from: "east_croydon",
    to: "clapham_junction",
    lineId: "southern",
    scheduledMins: 10,
  },
  {
    from: "clapham_junction",
    to: "victoria",
    lineId: "southern",
    scheduledMins: 7,
  },
  {
    from: "balham",
    to: "clapham_junction",
    lineId: "southern",
    scheduledMins: 5,
  },
  {
    from: "east_croydon",
    to: "london_bridge",
    lineId: "southern",
    scheduledMins: 16,
  },
  {
    from: "sevenoaks",
    to: "bromley_south",
    lineId: "southeastern",
    scheduledMins: 14,
  },
  {
    from: "bromley_south",
    to: "victoria",
    lineId: "southeastern",
    scheduledMins: 17,
  },
  {
    from: "bromley_south",
    to: "lewisham",
    lineId: "southeastern",
    scheduledMins: 13,
  },
  {
    from: "lewisham",
    to: "london_bridge",
    lineId: "southeastern",
    scheduledMins: 9,
  },
  {
    from: "peckham_rye",
    to: "victoria",
    lineId: "southeastern",
    scheduledMins: 12,
  },
  {
    from: "shenfield",
    to: "stratford",
    lineId: "greater_anglia",
    scheduledMins: 16,
  },
  {
    from: "stratford",
    to: "liverpool_street",
    lineId: "greater_anglia",
    scheduledMins: 7,
  },
  {
    from: "tottenham_hale",
    to: "liverpool_street",
    lineId: "greater_anglia",
    scheduledMins: 12,
  },
  {
    from: "watford_junction",
    to: "euston",
    lineId: "lnr",
    scheduledMins: 16,
  },
  {
    from: "barking",
    to: "liverpool_street",
    lineId: "c2c",
    scheduledMins: 15,
  },
];

function haversineMeters(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const earthRadius = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * earthRadius * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function deterministicUnitNoise(key: string): number {
  let hash = 2166136261;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return ((hash >>> 0) % 1000) / 1000 - 0.5;
}

/** Spread one illustrative school walk across every rating and type. */
function demoSchoolWalks(stationId: string, nearest: number): SchoolWalks {
  const extra = (choice: string, max: number) =>
    Math.round((deterministicUnitNoise(`${stationId}:${choice}`) + 0.5) * max);
  const secondary = nearest + 3 + extra("secondary", 8);
  const outstandingPrimary = nearest + extra("outstanding_primary", 12);
  // Leave some areas without a match, as in the real data.
  const outstandingSecondary =
    extra("no_match", 3) === 0
      ? null
      : secondary + extra("outstanding_secondary", 20);
  const expectedPrimary = nearest - extra("expected_primary", 2);
  return {
    expected_any: expectedPrimary,
    expected_primary: expectedPrimary,
    expected_secondary: secondary - extra("expected_secondary", 3),
    good_any: nearest,
    good_primary: nearest,
    good_secondary: secondary,
    outstanding_any: Math.min(
      outstandingPrimary,
      outstandingSecondary ?? outstandingPrimary,
    ),
    outstanding_primary: outstandingPrimary,
    outstanding_secondary: outstandingSecondary,
  };
}

/**
 * Combine two commute times for Couple Overlap mode, propagating unreachable
 * (null) if either partner cannot reach the hex.
 */
export function combineMaxMinutes(
  a: number | null,
  b: number | null,
): number | null {
  if (a === null || b === null) {
    return null;
  }
  return Math.max(a, b);
}

interface AdjacencyItem {
  readonly neighborId: string;
  readonly lineId: string;
  readonly scheduledMins: number;
}

interface ModeRouteTable {
  readonly distByStation: ReadonlyMap<string, number>;
  readonly pathByStation: ReadonlyMap<string, TransitPathResult>;
}

/** List the ways to a station within the limit, in the order that settles ties. */
function getAllowedWays(
  { walkMins, cycleMins, driveMins }: CandidateWalk,
  mode: AccessMode,
  maxMins: number,
): (readonly [ResolvedAccessMode, number])[] {
  const mins = { walk: walkMins, cycle: cycleMins, drive: driveMins };
  return waysIn(mode).flatMap((way) =>
    mins[way] <= capAccessMins(way, maxMins) ? [[way, mins[way]] as const] : [],
  );
}

/**
 * Built-in deterministic London commuter-belt H3 routing engine.
 * Used out of the box when remote WASM/R2 snapshots are not configured.
 */
export class LondonDemoEngine {
  private readonly stationMap: ReadonlyMap<string, StationDef>;
  private readonly canonicalStationsByHex: ReadonlyMap<string, StationDef>;
  private readonly adjacency: ReadonlyMap<string, readonly AdjacencyItem[]>;
  private readonly hexCells: readonly HexGeometryMeta[];
  private readonly hexById: ReadonlyMap<string, HexGeometryMeta>;
  private readonly routeCache = new Map<string, ModeRouteTable>();

  constructor() {
    const stationMap = new Map<string, StationDef>();
    const canonicalStationsByHex = new Map<string, StationDef>();
    for (const station of STATIONS) {
      stationMap.set(station.id, station);
      canonicalStationsByHex.set(
        latLngToCell(station.lat, station.lng, 9),
        station,
      );
    }
    this.stationMap = stationMap;
    this.canonicalStationsByHex = canonicalStationsByHex;

    const adj = new Map<string, AdjacencyItem[]>();
    for (const station of STATIONS) {
      adj.set(station.id, []);
    }
    for (const edge of EDGES) {
      adj.get(edge.from)?.push({
        neighborId: edge.to,
        lineId: edge.lineId,
        scheduledMins: edge.scheduledMins,
      });
      adj.get(edge.to)?.push({
        neighborId: edge.from,
        lineId: edge.lineId,
        scheduledMins: edge.scheduledMins,
      });
    }
    this.adjacency = adj;

    const cellSet = new Set<string>();
    for (const station of STATIONS) {
      const centerCell = latLngToCell(station.lat, station.lng, 9);
      const disk = gridDisk(centerCell, station.catchmentRings);
      for (const h3Index of disk) {
        cellSet.add(h3Index);
      }
    }

    interface RawDemoHex {
      readonly h3Index: string;
      readonly lat: number;
      readonly lng: number;
      readonly walks: readonly CandidateWalk[];
      readonly medianRentGbp: number;
      readonly medianRent1BedGbp: number;
      readonly medianRent2BedGbp: number;
      readonly medianRent3BedGbp: number;
      readonly medianPriceKGbp: number;
      readonly residentialX10: number;
      readonly totalX10: number;
      readonly violenceX10: number;
      readonly asbOrderX10: number;
      readonly burglaryRobberyX10: number;
      readonly vehicleX10: number;
      readonly highFootfall: boolean;
      readonly neighbourhood?: NeighbourhoodSummary;
    }

    const rawHexes: RawDemoHex[] = [];
    for (const h3Index of cellSet) {
      const [lat, lng] = cellToLatLng(h3Index);
      const hexSouth = isSouthOfThames(lat, lng);
      const nearby: { station: StationDef; distM: number }[] = [];
      for (const station of STATIONS) {
        const straight = haversineMeters(lat, lng, station.lat, station.lng);
        if (straight > 2400) {
          continue;
        }
        const distM = walkingDistanceMetres(
          lat,
          lng,
          station.lat,
          station.lng,
          hexSouth,
        );
        if (distM <= 2400) {
          nearby.push({ station, distM });
        }
      }
      if (nearby.length === 0) {
        continue;
      }
      nearby.sort((a, b) => a.distM - b.distM);
      const top = nearby.slice(0, 3);
      const primary = top[0];
      if (!primary) {
        continue;
      }

      const walks: CandidateWalk[] = top.map((entry) => {
        const distKm = entry.distM / 1000;
        return {
          stationId: entry.station.id,
          walkMins: Math.max(
            1,
            Math.round(
              (entry.distM * STREET_DETOUR_FACTOR) / WALK_SPEED_M_PER_MIN,
            ),
          ),
          cycleMins: Math.max(
            1,
            Math.ceil(((distKm * CYCLE_DETOUR_FACTOR) / CYCLE_SPEED_KM_PER_HOUR) * 60) +
              CYCLE_OVERHEAD_MINS,
          ),
          driveMins:
            Math.ceil(((distKm * CYCLE_DETOUR_FACTOR) / DRIVE_SPEED_KM_PER_HOUR) * 60) +
            PARKING_MINS,
        };
      });

      const proximityFactor = 1.03 - Math.min(primary.distM / 1800, 1) * 0.08;
      const noise = deterministicUnitNoise(h3Index) * 0.04;
      const rentRaw =
        primary.station.baseRentGbp * (proximityFactor + noise);
      const priceRaw =
        primary.station.basePriceKGbp * (proximityFactor + noise);
      const medianRentGbp = Math.round(rentRaw / 10) * 10;

      // Build deterministic illustrative crime rates with mild distance decay
      // from each station hub and exact 4-category tenths summing to residential.
      const crimeProfile = DEMO_STATION_CRIME[primary.station.id] ?? {
        baseRatePer1k: 55,
      };
      const crimeDistFactor = 1.04 - Math.min(primary.distM / 2000, 1) * 0.14;
      const crimeNoise = deterministicUnitNoise(`${h3Index}:crime`) * 0.1;
      const residentialX10 = Math.max(
        180,
        Math.round(
          crimeProfile.baseRatePer1k * (crimeDistFactor + crimeNoise) * 10,
        ),
      );
      const highFootfall =
        crimeProfile.highFootfall === true && primary.distM <= 1200;
      const violenceShare =
        0.38 + deterministicUnitNoise(`${h3Index}:crime_v`) * 0.04;
      const asbShare =
        0.32 + deterministicUnitNoise(`${h3Index}:crime_a`) * 0.04;
      const burglaryShare =
        0.16 + deterministicUnitNoise(`${h3Index}:crime_b`) * 0.03;
      const violenceX10 = Math.round(residentialX10 * violenceShare);
      const asbOrderX10 = Math.round(residentialX10 * asbShare);
      const burglaryRobberyX10 = Math.round(residentialX10 * burglaryShare);
      const vehicleX10 = Math.max(
        0,
        residentialX10 - violenceX10 - asbOrderX10 - burglaryRobberyX10,
      );
      const extraTheftFactor = highFootfall
        ? 0.45 + (deterministicUnitNoise(`${h3Index}:crime_t`) + 0.5) * 0.25
        : 0.14 + (deterministicUnitNoise(`${h3Index}:crime_t`) + 0.5) * 0.1;
      const totalX10 = Math.max(
        residentialX10,
        Math.round(residentialX10 * (1 + extraTheftFactor)),
      );

      const nbProfile = DEMO_STATION_NEIGHBOURHOOD[primary.station.id];
      let neighbourhood: NeighbourhoodSummary | undefined;
      if (nbProfile) {
        const distMinsOffset = Math.round(primary.distM / 450);
        const parkWalkMins = Math.max(
          1,
          Math.min(
            20,
            nbProfile.parkWalkMins +
              Math.round(deterministicUnitNoise(`${h3Index}:nb_park`) * 3),
          ),
        );
        const supermarketWalkMins = Math.max(
          1,
          Math.min(
            18,
            nbProfile.supermarketWalkMins +
              distMinsOffset +
              Math.round(deterministicUnitNoise(`${h3Index}:nb_shop`) * 2),
          ),
        );
        const gymWalkMins = Math.max(
          1,
          Math.min(
            20,
            nbProfile.gymWalkMins +
              distMinsOffset +
              Math.round(deterministicUnitNoise(`${h3Index}:nb_gym`) * 2),
          ),
        );
        const schoolWalkMins = Math.max(
          2,
          Math.min(
            18,
            nbProfile.parkWalkMins +
              3 +
              distMinsOffset +
              Math.round(deterministicUnitNoise(`${h3Index}:nb_school`) * 2),
          ),
        );
        const gpWalkMins = Math.max(
          2,
          Math.min(
            20,
            nbProfile.supermarketWalkMins +
              3 +
              distMinsOffset +
              Math.round(deterministicUnitNoise(`${h3Index}:nb_gp`) * 2),
          ),
        );
        const hospitalWalkMins = Math.max(
          2,
          Math.min(
            45,
            (nbProfile.hospitalWalkMins ?? nbProfile.gymWalkMins * 4 + 6) +
              distMinsOffset * 2 +
              Math.round(deterministicUnitNoise(`${h3Index}:nb_hosp`) * 4),
          ),
        );
        const gigabitPct = Math.max(
          50,
          Math.min(
            100,
            Math.round(
              nbProfile.gigabitPct +
                deterministicUnitNoise(`${h3Index}:nb_giga`) * 6,
            ),
          ),
        );
        const no2Ugm3 =
          Math.round(
            Math.max(
              8,
              nbProfile.no2Ugm3 +
                deterministicUnitNoise(`${h3Index}:nb_no2`) * 2.4,
            ) * 10,
          ) / 10;
        const pm25Ugm3 =
          Math.round(
            Math.max(
              5,
              nbProfile.pm25Ugm3 +
                deterministicUnitNoise(`${h3Index}:nb_pm25`) * 0.8,
            ) * 10,
          ) / 10;
        neighbourhood = {
          boroughName: nbProfile.boroughName,
          outcode: nbProfile.outcode,
          councilTaxBandDGbp: nbProfile.councilTaxBandDGbp,
          parkWalkMins,
          supermarketWalkMins,
          gymWalkMins,
          schoolWalks: demoSchoolWalks(primary.station.id, schoolWalkMins),
          gpWalkMins,
          hospitalWalkMins,
          gigabitPct,
          no2Ugm3,
          pm25Ugm3,
          greenSpacePct: 40 - 2 * parkWalkMins,
        };
      }

      // Match the illustrative bedroom rent ratios in router-core fixtures.rs.
      rawHexes.push({
        h3Index,
        lat,
        lng,
        walks,
        medianRentGbp,
        medianRent1BedGbp: Math.round((medianRentGbp * 0.78) / 10) * 10,
        medianRent2BedGbp: Math.round((medianRentGbp * 1.05) / 10) * 10,
        medianRent3BedGbp: Math.round((medianRentGbp * 1.35) / 10) * 10,
        medianPriceKGbp: Math.round(priceRaw / 5) * 5,
        residentialX10,
        totalX10,
        violenceX10,
        asbOrderX10,
        burglaryRobberyX10,
        vehicleX10,
        highFootfall,
        ...(neighbourhood !== undefined ? { neighbourhood } : {}),
      });
    }

    const sortedByCrime = [...rawHexes].sort(
      (a, b) =>
        a.residentialX10 - b.residentialX10 ||
        a.h3Index.localeCompare(b.h3Index),
    );
    const percentileByHex = new Map<string, number>();
    const totalCount = sortedByCrime.length;
    let groupStart = 0;
    while (groupStart < totalCount) {
      const rate = sortedByCrime[groupStart]!.residentialX10;
      let groupEnd = groupStart + 1;
      while (
        groupEnd < totalCount &&
        sortedByCrime[groupEnd]!.residentialX10 === rate
      ) {
        groupEnd += 1;
      }
      // Match ETL empirical CDF ceil(100 * count_le / n) so tied rates share one rank.
      const pct = Math.min(
        100,
        Math.max(1, Math.ceil((groupEnd / totalCount) * 100)),
      );
      for (let i = groupStart; i < groupEnd; i += 1) {
        percentileByHex.set(sortedByCrime[i]!.h3Index, pct);
      }
      groupStart = groupEnd;
    }

    const hexCells: HexGeometryMeta[] = [];
    const hexById = new Map<string, HexGeometryMeta>();
    for (const raw of rawHexes) {
      const meta: HexGeometryMeta = {
        h3Index: raw.h3Index,
        lat: raw.lat,
        lng: raw.lng,
        walks: raw.walks,
        medianRentGbp: raw.medianRentGbp,
        medianRent1BedGbp: raw.medianRent1BedGbp,
        medianRent2BedGbp: raw.medianRent2BedGbp,
        medianRent3BedGbp: raw.medianRent3BedGbp,
        medianPriceKGbp: raw.medianPriceKGbp,
        crime: {
          residentialRatePer1k: raw.residentialX10 / 10,
          totalRatePer1k: raw.totalX10 / 10,
          violenceRatePer1k: raw.violenceX10 / 10,
          asbOrderRatePer1k: raw.asbOrderX10 / 10,
          burglaryRobberyRatePer1k: raw.burglaryRobberyX10 / 10,
          vehicleRatePer1k: raw.vehicleX10 / 10,
          percentileRank: percentileByHex.get(raw.h3Index) ?? 50,
          highFootfall: raw.highFootfall,
          monthsCovered: DEMO_CRIME_MONTHS_COVERED,
          latestYearMonth: DEMO_CRIME_LATEST_YEAR_MONTH,
        },
        ...(raw.neighbourhood !== undefined
          ? { neighbourhood: raw.neighbourhood }
          : {}),
      };
      hexCells.push(meta);
      hexById.set(raw.h3Index, meta);
    }

    this.hexCells = hexCells;
    this.hexById = hexById;
  }

  public getHexCount(): number {
    return this.hexCells.length;
  }

  /** Collect made-up figures that limit, rank and colour areas. */
  public getAreaFigures(): AreaFigures {
    const orUnknown = (
      read: (nb?: NeighbourhoodSummary) => number | null | undefined,
    ) => Uint8Array.from(this.hexCells, (hex) => read(hex.neighbourhood) ?? 255);
    return {
      h3Indexes: this.hexCells.map((hex) => hex.h3Index),
      parkWalkMins: orUnknown((nb) => nb?.parkWalkMins),
      supermarketWalkMins: orUnknown((nb) => nb?.supermarketWalkMins),
      gymWalkMins: orUnknown((nb) => nb?.gymWalkMins),
      noiseDb: orUnknown((nb) => nb?.noiseDb),
      greenSpacePct: orUnknown((nb) => nb?.greenSpacePct),
      schoolWalkMins: Object.fromEntries(
        SCHOOL_KEYS.map((key) => [key, orUnknown((nb) => nb?.schoolWalks?.[key])]),
      ),
      no2Ugm3X10: Uint16Array.from(this.hexCells, (hex) =>
        Math.round((hex.neighbourhood?.no2Ugm3 ?? 0) * 10),
      ),
      councilTaxBandDGbp: Uint16Array.from(
        this.hexCells,
        (hex) => hex.neighbourhood?.councilTaxBandDGbp ?? 0,
      ),
    };
  }

  public getTransitNetwork(): TransitNetworkOverlay {
    const segments: TransitSegmentInput[] = [];
    for (const edge of EDGES) {
      const line = LINES[edge.lineId];
      if (
        !line ||
        (line.mode !== "tube" &&
          line.mode !== "elizabeth" &&
          line.mode !== "overground" &&
          line.mode !== "dlr" &&
          line.mode !== "national_rail")
      ) {
        continue;
      }
      const fromStation = this.stationMap.get(edge.from);
      const toStation = this.stationMap.get(edge.to);
      if (!fromStation || !toStation) {
        continue;
      }
      segments.push({
        rawLineName: line.name,
        mode: line.mode,
        fromName: fromStation.name,
        toName: toStation.name,
        fromCoords: [fromStation.lng, fromStation.lat],
        toCoords: [toStation.lng, toStation.lat],
      });
    }
    return buildTransitNetworkOverlay(segments);
  }

  public getStationHex(stationId: string): string | null {
    const station = this.stationMap.get(stationId);
    if (!station) {
      return null;
    }
    const h3Index = latLngToCell(station.lat, station.lng, 9);
    return this.hexById.has(h3Index) ? h3Index : null;
  }

  public resolvePin(pin: PinInput): ResolvedPin {
    if (pin.hubId) {
      const hub = OFFICE_HUBS.find((candidate) => candidate.id === pin.hubId);
      if (hub) {
        const station = this.stationMap.get(hub.primaryStationId);
        if (station) {
          return {
            lng: hub.lng,
            lat: hub.lat,
            label: hub.name,
            hubId: hub.id,
            snappedStationId: station.id,
            snappedStationName: station.name,
            officeWalkMins: pin.officeWalkMins,
            snapWalkMins: 2 + (pin.officeWalkMins ?? 0),
          };
        }
      }
    }

    let nearest = STATIONS[0];
    let minDist = Number.POSITIVE_INFINITY;
    for (const station of STATIONS) {
      const d = haversineMeters(pin.lat, pin.lng, station.lat, station.lng);
      if (d < minDist) {
        minDist = d;
        nearest = station;
      }
    }

    if (!nearest) {
      throw new Error("Station network is empty.");
    }

    const snapWalkMins = Math.max(
      1,
      Math.round((minDist * STREET_DETOUR_FACTOR) / WALK_SPEED_M_PER_MIN),
    );
    if (!Number.isFinite(snapWalkMins) || snapWalkMins > 25) {
      throw new Error(
        `No demo station within a 25 min walk of ${pin.label}. Move the pin closer to a station.`,
      );
    }

    return {
      lng: pin.lng,
      lat: pin.lat,
      label: pin.label,
      hubId: pin.hubId,
      snappedStationId: nearest.id,
      snappedStationName: nearest.name,
      snapWalkMins,
    };
  }

  public computeIsochrone(request: IsochroneRequest): IsochroneResponse {
    const start = performance.now();
    const resolvedA = this.resolvePin(request.pinA);
    const resolvedB = request.pinB ? this.resolvePin(request.pinB) : null;
    const accessMode: AccessMode = request.accessMode ?? DEFAULT_ACCESS_MODE;
    const maxAccessMins = clampMaxAccessMins(
      request.maxAccessMins,
      accessMode,
    );

    const tablesA = this.getTablesForTarget(
      resolvedA.snappedStationId,
      request.trip,
      request.maxChanges,
    );
    const tablesB = resolvedB
      ? this.getTablesForTarget(
          resolvedB.snappedStationId,
          request.trip,
          request.maxChanges,
        )
      : null;

    const cells: HexCommuteCell[] = [];

    for (const hex of this.hexCells) {
      const nearestStation = this.nearestStationMetadataForHex(hex);
      const evalA = this.evaluateHexForPin(
        hex,
        resolvedA,
        tablesA,
        request.mode,
        accessMode,
        maxAccessMins,
      );
      if (!resolvedB || !tablesB) {
        const activePinA = this.pickMode(evalA, request.mode);
        cells.push({
          h3Index: hex.h3Index,
          scheduledMins: evalA.scheduledMins,
          p50Mins: evalA.p50Mins,
          p90Mins: evalA.p90Mins,
          medianRentGbp: hex.medianRentGbp,
          medianRent1BedGbp: hex.medianRent1BedGbp,
          medianRent2BedGbp: hex.medianRent2BedGbp,
          medianRent3BedGbp: hex.medianRent3BedGbp,
          medianPriceKGbp: hex.medianPriceKGbp,
          crimeRatePer1k: hex.crime.residentialRatePer1k,
          bestStationId: evalA.bestStationId,
          bestStationName: evalA.bestStationName,
          ...nearestStation,
          walkMins: evalA.walkMins,
          ...(evalA.accessMode ? { accessMode: evalA.accessMode } : {}),
          pinAMins: activePinA,
          pinBMins: null,
        });
      } else {
        const evalB = this.evaluateHexForPin(
          hex,
          resolvedB,
          tablesB,
          request.mode,
          accessMode,
          maxAccessMins,
        );
        const pinAMins = this.pickMode(evalA, request.mode);
        const pinBMins = this.pickMode(evalB, request.mode);
        const bindingA =
          pinAMins === null || (pinBMins !== null && pinAMins >= pinBMins);
        const primaryEval = bindingA ? evalA : evalB;

        cells.push({
          h3Index: hex.h3Index,
          scheduledMins: combineMaxMinutes(
            evalA.scheduledMins,
            evalB.scheduledMins,
          ),
          p50Mins: combineMaxMinutes(evalA.p50Mins, evalB.p50Mins),
          p90Mins: combineMaxMinutes(evalA.p90Mins, evalB.p90Mins),
          medianRentGbp: hex.medianRentGbp,
          medianRent1BedGbp: hex.medianRent1BedGbp,
          medianRent2BedGbp: hex.medianRent2BedGbp,
          medianRent3BedGbp: hex.medianRent3BedGbp,
          medianPriceKGbp: hex.medianPriceKGbp,
          crimeRatePer1k: hex.crime.residentialRatePer1k,
          bestStationId: primaryEval.bestStationId,
          bestStationName: primaryEval.bestStationName,
          ...nearestStation,
          walkMins: primaryEval.walkMins,
          ...(primaryEval.accessMode
            ? { accessMode: primaryEval.accessMode }
            : {}),
          pinAMins,
          pinBMins,
        });
      }
    }

    const computeMs = Math.round((performance.now() - start) * 10) / 10;
    return {
      requestId: request.requestId,
      mode: request.mode,
      cells,
      computeMs,
      engineSource: "demo",
      pinA: resolvedA,
      pinB: resolvedB,
    };
  }

  /** Find the route that explainHex would show for every area at once. */
  public areaRoutes(request: AreaRoutesRequest): AreaRoutes {
    const accessMode = request.accessMode ?? DEFAULT_ACCESS_MODE;
    const maxAccessMins = clampMaxAccessMins(request.maxAccessMins, accessMode);
    // Areas that share a station share its legs, so list each only once.
    const walk: readonly RouteLeg[] = [];
    const routeIds = new Map<readonly RouteLeg[] | null, number>();
    const drives = new Set<string>();
    const findRoutes = (input: PinInput): Uint32Array => {
      const pin = this.resolvePin(input);
      const tables = this.getTablesForTarget(
        pin.snappedStationId,
        request.trip,
        request.maxChanges,
      );
      return Uint32Array.from(this.hexCells, (hex) => {
        const { walkMins, legs, accessMode: access } = this.evaluateHexForPin(
          hex,
          pin,
          tables,
          request.mode,
          accessMode,
          maxAccessMins,
        );
        if (access === "drive") drives.add(hex.h3Index);
        const key =
          walkMins === undefined ? null : legs.length === 0 ? walk : legs;
        const id = routeIds.get(key) ?? routeIds.size;
        routeIds.set(key, id);
        return id;
      });
    };
    const pinA = findRoutes(request.pinA);
    const pinB = request.pinB && findRoutes(request.pinB);
    return {
      h3Indexes: this.hexCells.map((hex) => hex.h3Index),
      // Details leave out the demo's office walk, so match them.
      routes: [...routeIds.keys()].map((legs) => ({ legs, officeWalkMins: 0 })),
      pinA,
      pinB,
      drives,
    };
  }

  public explainHex(
    h3Index: string,
    mode: ReliabilityMode,
    trip: WeekdayTrip,
    pinA: PinInput,
    pinB: PinInput | null,
    _times?: Partial<CommuteTimes>,
    accessMode?: AccessMode,
    maxAccessMins?: number,
    quickTripPlaces: readonly PinInput[] = [],
    maxChanges: MaxChanges = null,
  ): HexExplanation {
    const effectiveAccessMode: AccessMode = accessMode ?? DEFAULT_ACCESS_MODE;
    const resolvedMaxAccessMins = clampMaxAccessMins(
      maxAccessMins,
      effectiveAccessMode,
    );
    const hex = this.hexById.get(h3Index);
    if (!hex) {
      throw new Error(`Unknown H3 cell: ${h3Index}`);
    }

    const resolvedA = this.resolvePin(pinA);
    const tablesA = this.getTablesForTarget(
      resolvedA.snappedStationId,
      trip,
      maxChanges,
    );
    const evalA = this.evaluateHexForPin(
      hex,
      resolvedA,
      tablesA,
      mode,
      effectiveAccessMode,
      resolvedMaxAccessMins,
    );
    const aMode = this.pickMode(evalA, mode);

    const homeCoords: readonly [number, number] = [hex.lng, hex.lat];
    const officeCoords: readonly [number, number] = [
      resolvedA.lng,
      resolvedA.lat,
    ];
    const priceSample = this.demoPriceSample(hex.h3Index);
    const quickTrips = this.quickCheckTrips(
      h3Index,
      effectiveAccessMode,
      resolvedMaxAccessMins,
      quickTripPlaces,
    );

    if (!pinB) {
      const driver = this.buildDegradationDriver(
        hex,
        evalA.legs,
        nameOffice(resolvedA),
        aMode,
        evalA.scheduledMins,
        evalA.p90Mins,
        mode,
        trip,
        effectiveAccessMode,
        resolvedMaxAccessMins,
        maxChanges,
      );
      return {
        h3Index: hex.h3Index,
        bestStationName: evalA.bestStationName,
        walkMins: evalA.walkMins,
        ...(evalA.accessMode
          ? { accessMode: evalA.accessMode, pinAAccessMode: evalA.accessMode }
          : {}),
        ...(evalA.directWalkMins !== undefined
          ? { directWalkMins: evalA.directWalkMins }
          : {}),
        scheduledMins: evalA.scheduledMins,
        p50Mins: evalA.p50Mins,
        p90Mins: evalA.p90Mins,
        medianRentGbp: hex.medianRentGbp,
        medianRent1BedGbp: hex.medianRent1BedGbp,
        medianRent2BedGbp: hex.medianRent2BedGbp,
        medianRent3BedGbp: hex.medianRent3BedGbp,
        medianPriceKGbp: hex.medianPriceKGbp,
        ...priceSample,
        crime: hex.crime,
        ...(hex.neighbourhood !== undefined
          ? { neighbourhood: hex.neighbourhood }
          : {}),
        quickTrips,
        weekdayQuickTrips: true,
        homeCoords,
        officeCoords,
        legs: evalA.legs,
        degradationDriver: driver,
        reliabilityNotice: DEMO_NOTICE,
      };
    }

    const resolvedB = this.resolvePin(pinB);
    const tablesB = this.getTablesForTarget(
      resolvedB.snappedStationId,
      trip,
      maxChanges,
    );
    const evalB = this.evaluateHexForPin(
      hex,
      resolvedB,
      tablesB,
      mode,
      effectiveAccessMode,
      resolvedMaxAccessMins,
    );

    const bMode = this.pickMode(evalB, mode);
    const bindingIsA = aMode === null || (bMode !== null && aMode >= bMode);
    const bindingEval = bindingIsA ? evalA : evalB;
    const bindingActive = bindingIsA ? aMode : bMode;
    const bindingPin = bindingIsA ? resolvedA : resolvedB;

    const baseDriver = this.buildDegradationDriver(
      hex,
      bindingEval.legs,
      nameOffice(bindingPin),
      bindingActive,
      bindingEval.scheduledMins,
      bindingEval.p90Mins,
      mode,
      trip,
      effectiveAccessMode,
      resolvedMaxAccessMins,
      maxChanges,
    );

    const coupleDriver = `The longer commute is for ${bindingPin.label}: ${baseDriver}`;

    return {
      h3Index: hex.h3Index,
      bestStationName: bindingEval.bestStationName,
      walkMins: bindingEval.walkMins,
      ...(bindingEval.accessMode
        ? { accessMode: bindingEval.accessMode }
        : {}),
      ...(evalA.directWalkMins !== undefined
        ? { directWalkMins: evalA.directWalkMins }
        : {}),
      scheduledMins: combineMaxMinutes(
        evalA.scheduledMins,
        evalB.scheduledMins,
      ),
      p50Mins: combineMaxMinutes(evalA.p50Mins, evalB.p50Mins),
      p90Mins: combineMaxMinutes(evalA.p90Mins, evalB.p90Mins),
      medianRentGbp: hex.medianRentGbp,
      medianRent1BedGbp: hex.medianRent1BedGbp,
      medianRent2BedGbp: hex.medianRent2BedGbp,
      medianRent3BedGbp: hex.medianRent3BedGbp,
      medianPriceKGbp: hex.medianPriceKGbp,
      ...priceSample,
      crime: hex.crime,
      ...(hex.neighbourhood !== undefined
        ? { neighbourhood: hex.neighbourhood }
        : {}),
      quickTrips,
      weekdayQuickTrips: true,
      homeCoords,
      officeCoords,
      pinBOfficeCoords: [resolvedB.lng, resolvedB.lat],
      legs: evalA.legs,
      pinAStationName: evalA.bestStationName,
      pinAWalkMins: evalA.walkMins,
      ...(evalA.accessMode ? { pinAAccessMode: evalA.accessMode } : {}),
      pinBStationName: evalB.bestStationName,
      pinBWalkMins: evalB.walkMins,
      ...(evalB.accessMode ? { pinBAccessMode: evalB.accessMode } : {}),
      ...(evalB.directWalkMins !== undefined
        ? { pinBDirectWalkMins: evalB.directWalkMins }
        : {}),
      pinBLegs: evalB.legs,
      degradationDriver: coupleDriver,
      reliabilityNotice: DEMO_NOTICE,
    };
  }

  private demoPriceSample(
    h3Index: string,
  ): Pick<HexExplanation, "priceSalesCount" | "lastSoldDays"> {
    const countUnit = deterministicUnitNoise(`${h3Index}:sales`) + 0.5;
    const dateUnit = deterministicUnitNoise(`${h3Index}:last_sold`) + 0.5;
    return {
      priceSalesCount: 8 + Math.floor(countUnit * 35),
      lastSoldDays: DEMO_LAST_SOLD_BASE_DAYS + Math.floor(dateUnit * 91),
    };
  }

  /** Time the trip home from Soho, assuming late Saturday services. */
  private saturdayHomeMins(
    hex: HexGeometryMeta,
    accessMode: AccessMode,
    maxAccessMins: number,
  ): number | null {
    const soho = this.resolvePin(hubToPinInput(getOfficeHub("soho")));
    const table = this.getModeTable(soho.snappedStationId, "sat_late", "evening", null);
    const [drive, others] = [true, false].map(
      (drives) =>
        this.extractLegs(hex, soho, table, accessMode, maxAccessMins, drives).total,
    );
    const total = isWorthDriving(drive, others) ? drive! : others!;
    return capWithDirectWalk(
      total,
      estimateDirectWalkMins(hex.lat, hex.lng, soho.lat, soho.lng),
      directWalkCapMins(maxAccessMins),
    );
  }

  /** Time quick trips from an area without routing to the workplaces. */
  public quickCheckTrips(
    h3Index: string,
    accessMode: AccessMode,
    maxAccessMins: number,
    places: readonly PinInput[],
  ): QuickCheckTrips {
    const hex = this.hexById.get(h3Index);
    if (!hex) throw new Error(`Unknown H3 cell: ${h3Index}`);
    const timesTo = (pin: ResolvedPin, mode = accessMode): QuickTripTimes => {
      const { scheduledMins, p50Mins, p90Mins } = this.evaluateHexForPin(
        hex,
        pin,
        this.getTablesForTarget(pin.snappedStationId, "morning"),
        "p90",
        mode,
        maxAccessMins,
      );
      return { scheduledMins, p50Mins, p90Mins };
    };

    const viaGateways = (
      gateways: readonly Omit<Gateway, "stopNames">[],
      mode = accessMode,
    ): QuickTripTimes => {
      if (mode !== "drive" && hasWay(mode, "drive")) {
        // Compare the ways over every station at once, as the real engine does.
        const drive = viaGateways(gateways, "drive");
        const others = viaGateways(gateways, withoutDriving(mode));
        return isWorthDriving(drive.scheduledMins, others.scheduledMins) ? drive : others;
      }
      const best = {
        scheduledMins: null as number | null,
        p50Mins: null as number | null,
        p90Mins: null as number | null,
      };
      for (const { demoStationId, allowanceMins } of gateways) {
        const station = this.stationMap.get(demoStationId ?? "");
        if (!station) continue;
        const gatewayPin: ResolvedPin = {
          lng: station.lng,
          lat: station.lat,
          label: station.name,
          snappedStationId: station.id,
          snappedStationName: station.name,
          snapWalkMins: 0,
        };
        const toGateway = timesTo(gatewayPin, mode);
        for (const key of ["scheduledMins", "p50Mins", "p90Mins"] as const) {
          const mins = toGateway[key];
          if (mins === null) continue;
          best[key] = Math.min(best[key] ?? Infinity, mins + allowanceMins);
        }
      }
      return best;
    };
    const addTimes = (place: PinInput): QuickTripPlaceTime => {
      if (place === HEATHROW_PIN) {
        // Go via West London rail hubs plus a typical Elizabeth/Piccadilly leg.
        const times = viaGateways([
          { demoStationId: "paddington", allowanceMins: 22 },
          { demoStationId: "ealing_broadway", allowanceMins: 18 },
          { demoStationId: "hammersmith", allowanceMins: 34 },
        ]);
        return { ...place, times };
      }
      const orWalk = (mins: number | null) =>
        capWithDirectWalk(
          mins,
          estimateDirectWalkMins(hex.lat, hex.lng, place.lat, place.lng),
          directWalkCapMins(maxAccessMins),
        );
      // Go by a direct train, as the demo network does not reach Gatwick.
      const gateways = isAtGatwick(place)
        ? [
            { demoStationId: "victoria", allowanceMins: 47 },
            { demoStationId: "london_bridge", allowanceMins: 45 },
            { demoStationId: "east_croydon", allowanceMins: 23 },
          ]
        : findGateways(place);
      if (gateways) {
        const { scheduledMins, p50Mins, p90Mins } = viaGateways(gateways);
        const times = {
          scheduledMins: orWalk(scheduledMins),
          p50Mins: orWalk(p50Mins),
          p90Mins: orWalk(p90Mins),
        };
        return { ...place, times };
      }
      try {
        return { ...place, times: timesTo(this.resolvePin(place)) };
      } catch {
        // A place with no station nearby can still be a short walk away.
        const walk = orWalk(null);
        const times = { scheduledMins: walk, p50Mins: walk, p90Mins: walk };
        return { ...place, times };
      }
    };
    const placeTimes = places.map(addTimes);

    return {
      presets: QUICK_TRIP_PRESETS.map(addTimes),
      saturdayHomeMins: this.saturdayHomeMins(hex, accessMode, maxAccessMins),
      ...(placeTimes.length > 0 ? { places: placeTimes } : {}),
    };
  }

  private pickMode(
    evaluated: {
      scheduledMins: number | null;
      p50Mins: number | null;
      p90Mins: number | null;
    },
    mode: ReliabilityMode,
  ): number | null {
    switch (mode) {
      case "scheduled":
        return evaluated.scheduledMins;
      case "p50":
        return evaluated.p50Mins;
      case "p90":
        return evaluated.p90Mins;
    }
  }

  private getTablesForTarget(
    targetStationId: string,
    trip: WeekdayTrip,
    maxChanges: MaxChanges = null,
  ): Record<ReliabilityMode, ModeRouteTable> {
    return {
      scheduled: this.getModeTable(targetStationId, "scheduled", trip, maxChanges),
      p50: this.getModeTable(targetStationId, "p50", trip, maxChanges),
      p90: this.getModeTable(targetStationId, "p90", trip, maxChanges),
    };
  }

  private getModeTable(
    targetStationId: string,
    mode: DemoProfile,
    trip: WeekdayTrip,
    maxChanges: MaxChanges,
  ): ModeRouteTable {
    const homebound = isHomebound(trip);
    const key = `${targetStationId}:${mode}:${homebound}:${maxChanges}`;
    const cached = this.routeCache.get(key);
    if (cached) {
      return cached;
    }
    const computed = this.computeShortestPathsToTarget(
      targetStationId,
      mode,
      homebound,
      maxChanges,
    );
    this.routeCache.set(key, computed);
    return computed;
  }

  private computeShortestPathsToTarget(
    targetStationId: string,
    mode: DemoProfile,
    homebound: boolean,
    maxChanges: MaxChanges,
  ): ModeRouteTable {
    const transferMins =
      mode === "sat_late"
        ? SAT_LATE_TRANSFER_PENALTY_MINS
        : TRANSFER_PENALTY_MINS;

    interface StateNode {
      readonly stationId: string;
      readonly lineId: string | null;
      readonly rides: number;
      readonly cost: number;
      readonly parentKey: string | null;
    }

    const startKey = `${targetStationId}::START`;
    const bestCost = new Map<string, number>([[startKey, 0]]);
    const nodes = new Map<string, StateNode>([
      [
        startKey,
        {
          stationId: targetStationId,
          lineId: null,
          rides: 0,
          cost: 0,
          parentKey: null,
        },
      ],
    ]);

    const queue: { key: string; cost: number }[] = [{ key: startKey, cost: 0 }];

    while (queue.length > 0) {
      let minIdx = 0;
      for (let i = 1; i < queue.length; i += 1) {
        const current = queue[i];
        const minItem = queue[minIdx];
        if (current && minItem && current.cost < minItem.cost) {
          minIdx = i;
        }
      }
      const popped = queue.splice(minIdx, 1)[0];
      if (!popped) {
        break;
      }

      const known = bestCost.get(popped.key);
      if (known === undefined || popped.cost > known) {
        continue;
      }

      const state = nodes.get(popped.key);
      if (!state) {
        continue;
      }

      const neighbors = this.adjacency.get(state.stationId) ?? [];
      for (const edge of neighbors) {
        const line = LINES[edge.lineId];
        if (!line) {
          continue;
        }

        const isNewLine = state.lineId !== edge.lineId;
        const rides = state.rides + (isNewLine ? 1 : 0);
        if (maxChanges !== null && rides > maxChanges + 1) {
          continue;
        }
        let stepCost = this.segmentCost(edge.scheduledMins, line, mode);
        if (isNewLine) {
          stepCost += this.boardingCost(line, mode);
          if (state.lineId !== null) {
            stepCost += transferMins;
          }
        }

        const nextCost = popped.cost + stepCost;
        if (nextCost > MAX_ROUTABLE_MINS) {
          continue;
        }

        // With a limit, a slower way here with fewer rides may still be the
        // only one that can finish, so track it separately.
        const nextKey = `${edge.neighborId}::${edge.lineId}${
          maxChanges === null ? "" : `::${rides}`
        }`;
        const prevBest = bestCost.get(nextKey);
        if (prevBest === undefined || nextCost < prevBest) {
          bestCost.set(nextKey, nextCost);
          nodes.set(nextKey, {
            stationId: edge.neighborId,
            lineId: edge.lineId,
            rides,
            cost: nextCost,
            parentKey: popped.key,
          });
          queue.push({ key: nextKey, cost: nextCost });
        }
      }
    }

    const bestStatePerStation = new Map<string, StateNode>();
    for (const node of nodes.values()) {
      const existing = bestStatePerStation.get(node.stationId);
      if (!existing || node.cost < existing.cost) {
        bestStatePerStation.set(node.stationId, node);
      }
    }

    const distByStation = new Map<string, number>();
    const pathByStation = new Map<string, TransitPathResult>();

    for (const [stationId, endNode] of bestStatePerStation.entries()) {
      const roundedTotal = Math.round(endNode.cost);
      distByStation.set(stationId, roundedTotal);

      // Parent pointers lead towards the office. Follow them backwards on the
      // trip home, which the demo assumes takes as long as the trip to work.
      const segments: {
        fromId: string;
        toId: string;
        lineId: string;
        mins: number;
      }[] = [];

      let cursor: StateNode | undefined = endNode;
      while (cursor && cursor.parentKey !== null) {
        const parent = nodes.get(cursor.parentKey);
        if (!parent || !cursor.lineId) {
          break;
        }
        // Round running costs, not segments, so the legs add up to the total.
        // The step includes any change of line, which gets its own leg below.
        const changesLine =
          parent.lineId !== null && parent.lineId !== cursor.lineId;
        const stepMins = Math.round(cursor.cost) - Math.round(parent.cost);
        segments.push({
          fromId: homebound ? parent.stationId : cursor.stationId,
          toId: homebound ? cursor.stationId : parent.stationId,
          lineId: cursor.lineId,
          mins: stepMins - (changesLine ? transferMins : 0),
        });
        cursor = parent;
      }

      if (homebound) segments.reverse();

      const legs: RouteLeg[] = [];

      for (const seg of segments) {
        const line = LINES[seg.lineId];
        const fromStation = this.stationMap.get(seg.fromId);
        const toStation = this.stationMap.get(seg.toId);
        if (!line || !fromStation || !toStation) {
          continue;
        }

        const fromCoords: readonly [number, number] = [
          fromStation.lng,
          fromStation.lat,
        ];
        const toCoords: readonly [number, number] = [
          toStation.lng,
          toStation.lat,
        ];

        const prevLeg = legs[legs.length - 1];
        if (prevLeg && prevLeg.routeName === line.name) {
          legs[legs.length - 1] = {
            ...prevLeg,
            viaStops: [...(prevLeg.viaStops ?? []), prevLeg.toStop],
            toStop: toStation.name,
            toCoords,
            durationMins: prevLeg.durationMins + seg.mins,
          };
        } else {
          if (prevLeg) {
            legs.push({
              routeName: "Transfer",
              fromStop: fromStation.name,
              toStop: fromStation.name,
              fromCoords,
              toCoords: fromCoords,
              durationMins: transferMins,
              cancelRatePct: 0,
              p90DelayMins: 0,
            });
          }
          legs.push({
            routeName: line.name,
            operator: line.operator,
            mode: line.mode,
            fromStop: fromStation.name,
            toStop: toStation.name,
            viaStops: [],
            fromCoords,
            toCoords,
            durationMins: seg.mins,
            cancelRatePct: line.cancelRatePct,
            p90DelayMins: line.p90DelayMins,
          });
        }
      }

      pathByStation.set(stationId, {
        totalMins: roundedTotal,
        legs,
      });
    }

    return { distByStation, pathByStation };
  }

  private segmentCost(
    scheduledMins: number,
    line: LineProfile,
    mode: DemoProfile,
  ): number {
    switch (mode) {
      case "scheduled":
        return scheduledMins;
      case "p50":
        return scheduledMins * (1 + line.p50Stretch);
      case "p90":
        return scheduledMins * (1 + line.p90Stretch);
      case "sat_late":
        return scheduledMins * (1 + line.satLateStretch);
    }
  }

  private boardingCost(line: LineProfile, mode: DemoProfile): number {
    switch (mode) {
      case "scheduled":
        return line.scheduledWaitMins;
      case "p50":
        return line.scheduledWaitMins + line.p50DelayMins;
      case "p90":
        return line.scheduledWaitMins + line.p90DelayMins;
      case "sat_late":
        return line.satLateWaitMins + line.satLateExtraMins;
    }
  }

  private nearestStationMetadataForHex(
    hex: HexGeometryMeta,
  ): Pick<
    HexCommuteCell,
    "nearestStationId" | "nearestStationName" | "nearestStationMins"
  > {
    // Emit 0 min on a station's own entrance hex so neighbouring hexes (whose
    // rounded walk time is always >= 1 min) can never tie with or beat it.
    const canonical = this.canonicalStationsByHex.get(hex.h3Index);
    if (canonical) {
      return {
        nearestStationId: canonical.id,
        nearestStationName: canonical.name,
        nearestStationMins: 0,
      };
    }

    const nearestWalk = hex.walks[0];
    const nearestStation = nearestWalk
      ? this.stationMap.get(nearestWalk.stationId)
      : undefined;
    if (!nearestStation || !nearestWalk) {
      return {};
    }
    return {
      nearestStationId: nearestStation.id,
      nearestStationName: nearestStation.name,
      nearestStationMins: nearestWalk.walkMins,
    };
  }

  private evaluateHexForPin(
    hex: HexGeometryMeta,
    pin: ResolvedPin,
    tables: Record<ReliabilityMode, ModeRouteTable>,
    mode: ReliabilityMode,
    accessMode: AccessMode,
    maxAccessMins: number,
  ): {
    scheduledMins: number | null;
    p50Mins: number | null;
    p90Mins: number | null;
    bestStationId?: string;
    bestStationName?: string;
    walkMins?: number;
    accessMode?: ResolvedAccessMode;
    directWalkMins?: number;
    legs: readonly RouteLeg[];
  } {
    const find = (table: ModeRouteTable, drives: boolean) =>
      this.extractLegs(hex, pin, table, accessMode, maxAccessMins, drives);
    const drives = isWorthDriving(
      find(tables.scheduled, true).total,
      find(tables.scheduled, false).total,
    );
    const sched = find(tables.scheduled, drives);
    const p50 = find(tables.p50, drives);
    const p90 = find(tables.p90, drives);

    // Preserve strict monotonicity across integer rounding boundaries before capping.
    const rawScheduled = sched.total;
    const rawP50 =
      p50.total === null
        ? null
        : rawScheduled === null
          ? p50.total
          : Math.max(rawScheduled, p50.total);
    const rawP90 =
      p90.total === null
        ? null
        : rawP50 === null
          ? p90.total
          : Math.max(rawP50, p90.total);

    const directWalk =
      estimateDirectWalkMins(hex.lat, hex.lng, pin.lat, pin.lng) +
      (pin.officeWalkMins ?? 0);
    const walkCap = directWalkCapMins(maxAccessMins);
    const scheduledMins = capWithDirectWalk(rawScheduled, directWalk, walkCap);
    const p50Mins = capWithDirectWalk(rawP50, directWalk, walkCap);
    const p90Mins = capWithDirectWalk(rawP90, directWalk, walkCap);

    const rawActive =
      mode === "scheduled"
        ? rawScheduled
        : mode === "p50"
          ? rawP50
          : rawP90;
    const active =
      mode === "scheduled"
        ? sched
        : mode === "p50"
          ? p50
          : p90;
    const directWalkAlternative = getDirectWalkAlternative(directWalk, walkCap);

    if (isDirectWalkBetterOrEqual(rawActive, directWalk, walkCap)) {
      return {
        scheduledMins,
        p50Mins,
        p90Mins,
        bestStationName: pin.label,
        walkMins: directWalk,
        accessMode: "walk",
        directWalkMins: directWalkAlternative,
        legs: [],
      };
    }

    return {
      scheduledMins,
      p50Mins,
      p90Mins,
      bestStationId: active.stationId,
      bestStationName: active.stationName,
      walkMins: active.walkMins,
      accessMode: active.accessMode,
      directWalkMins: directWalkAlternative,
      legs: active.legs,
    };
  }

  private extractLegs(
    hex: HexGeometryMeta,
    pin: ResolvedPin,
    table: ModeRouteTable,
    accessMode: AccessMode,
    maxAccessMins: number,
    drives: boolean,
  ): {
    total: number | null;
    stationId?: string;
    stationName?: string;
    walkMins?: number;
    accessMode?: ResolvedAccessMode;
    legs: readonly RouteLeg[];
  } {
    let bestTotal = Number.POSITIVE_INFINITY;
    let bestStationId: string | undefined;
    let bestAccessMins: number | undefined;
    let bestAccessMode: ResolvedAccessMode | undefined;
    let bestPath: TransitPathResult | undefined;

    const consider = (
      stationId: string,
      candidateAccessMode: ResolvedAccessMode,
      accessMins: number,
      path: TransitPathResult,
    ) => {
      const total = accessMins + path.totalMins + pin.snapWalkMins;
      if (total <= MAX_ROUTABLE_MINS && total < bestTotal) {
        bestTotal = total;
        bestStationId = stationId;
        bestAccessMins = accessMins;
        bestAccessMode = candidateAccessMode;
        bestPath = path;
      }
    };

    for (const walk of hex.walks) {
      const path = table.pathByStation.get(walk.stationId);
      if (!path) {
        continue;
      }
      for (const [way, mins] of getAllowedWays(walk, accessMode, maxAccessMins)) {
        if (drives === (way === "drive")) consider(walk.stationId, way, mins, path);
      }
    }

    if (!bestPath || !bestStationId || bestAccessMins === undefined) {
      return { total: null, legs: [] };
    }

    return {
      total: Math.round(bestTotal),
      stationId: bestStationId,
      stationName: this.stationMap.get(bestStationId)?.name,
      walkMins: bestAccessMins,
      accessMode: bestAccessMode,
      legs: bestPath.legs,
    };
  }

  private hasStationWithinAccessLimit(
    hex: HexGeometryMeta,
    accessMode: AccessMode,
    maxAccessMins: number,
  ): boolean {
    return hex.walks.some(
      (walk) => getAllowedWays(walk, accessMode, maxAccessMins).length > 0,
    );
  }

  private buildDegradationDriver(
    hex: HexGeometryMeta,
    legs: readonly RouteLeg[],
    targetName: string,
    activeMins: number | null,
    scheduledMins: number | null,
    p90Mins: number | null,
    mode: ReliabilityMode,
    trip: WeekdayTrip,
    accessMode: AccessMode,
    maxAccessMins: number,
    maxChanges: MaxChanges,
  ): string {
    const direction = isHomebound(trip) ? "from" : "to";
    if (activeMins === null) {
      if (!this.hasStationWithinAccessLimit(hex, accessMode, maxAccessMins)) {
        return `No station within ${describeAccessLimit(accessMode, maxAccessMins)} ${direction} ${targetName} ${DEMO_DAYS[mode]}.`;
      }
      const route =
        maxChanges === null ? "" : ` by ${describeAllowedRoute(maxChanges)}`;
      return `Unreachable within ${MAX_ROUTABLE_MINS} min${route} ${direction} ${targetName} ${DEMO_DAYS[mode]}.`;
    }

    if (legs.length === 0) {
      return formatDirectWalkDriver(
        targetName,
        activeMins,
        isHomebound(trip),
      );
    }

    let worstLeg = legs[0];
    for (const leg of legs) {
      if (worstLeg && leg.p90DelayMins > worstLeg.p90DelayMins) {
        worstLeg = leg;
      }
    }
    if (!worstLeg) {
      return `Direct corridor ${direction} ${targetName}.`;
    }

    const p90Delta =
      scheduledMins !== null && p90Mins !== null ? p90Mins - scheduledMins : 0;
    return `The example assumes a ${worstLeg.cancelRatePct.toFixed(1)}% cancellation rate and a ${worstLeg.p90DelayMins} min delay on ${worstLeg.routeName} on a bad day (P90). On such a day, the journey ${direction} ${targetName} takes ${p90Delta} min longer than scheduled.`;
  }
}
