import { vi } from "vitest";
import {
  createShortlistPanel,
  type ShortlistPanel,
  type ShortlistPanelHandlers,
  type ShortlistPanelViewState,
} from "../src/ui/topAreas/panel";
import { DEFAULT_SHORTLIST_WEIGHTS } from "../src/ui/topAreas/weights";

export function makeViewState(
  overrides: Partial<ShortlistPanelViewState> = {},
): ShortlistPanelViewState {
  return {
    cells: [],
    mode: "p90",
    maxCutoffMins: 60,
    maxChanges: null,
    maxRentGbp: null,
    rentBedrooms: "1bed",
    maxCrimePer1k: null,
    hasCrime: true,
    sortBy: "best",
    weights: DEFAULT_SHORTLIST_WEIGHTS,
    coupleMode: false,
    loading: false,
    selectedHexId: null,
    pinnedHexIds: [],
    inspectorOpen: false,
    ...overrides,
  };
}

/** Create a panel that ignores what a test isn't about. */
export function createPanel(
  host: HTMLElement,
  handlers: Partial<ShortlistPanelHandlers> = {},
): ShortlistPanel {
  return createShortlistPanel(host, {
    onSelectArea: vi.fn(),
    onSelectHex: vi.fn(),
    onNumber: vi.fn(),
    onSortChange: vi.fn(),
    onWeightsChange: vi.fn(),
    onLoosen: vi.fn(),
    onMaxCrimeChange: vi.fn(),
    onExpandChange: vi.fn(),
    onNeedTotals: vi.fn(),
    onRestoreFocus: () => false,
    getTable: vi.fn(),
    onTableChange: vi.fn(),
    onToggleCompare: vi.fn(),
    table: {},
    ...handlers,
  });
}
