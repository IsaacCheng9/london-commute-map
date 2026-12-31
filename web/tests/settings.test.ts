// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { createSettings, type SettingsNeeds } from "../src/app/settings";
import { setState, state } from "../src/app/store";

it("redraws the map for a new kind of school only while it shows schools", () => {
  const refreshVisualLayers = vi.fn();
  const { onSchoolChange } = createSettings({
    setState,
    updateDetails: vi.fn(),
    hasAllowedAreas: () => false,
    refreshVisualLayers,
    refreshControlPanel: vi.fn(),
  } as Partial<SettingsNeeds> as SettingsNeeds);
  onSchoolChange("good_primary");
  expect(refreshVisualLayers).not.toHaveBeenCalled();

  setState({ overlayMode: "schools" });
  onSchoolChange("good_secondary");
  expect(state.schoolKey).toBe("good_secondary");
  expect(refreshVisualLayers).toHaveBeenCalledTimes(1);
});
