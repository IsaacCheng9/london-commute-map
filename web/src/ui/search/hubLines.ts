/** Signature serving transit lines for each quick-pick London office hub. */
import { MODE_TAG_COLOURS } from "../areaDetails/lineColour";

export interface HubLineDot {
  readonly name: string;
  readonly tagClass: string;
  readonly colour: string;
}

function hubLine(name: string, tagClass: string): HubLineDot {
  const colour = MODE_TAG_COLOURS[tagClass];
  if (!colour) {
    throw new Error(`Unknown mode tag colour: ${tagClass}`);
  }
  return { name, tagClass, colour };
}

/**
 * Map each preset office hub ID in `OFFICE_HUBS` to 3 signature London transit
 * lines serving that hub, using the app's canonical `MODE_TAG_COLOURS` tokens.
 */
export const HUB_LINES: Readonly<Record<string, readonly HubLineDot[]>> = {
  bank_monument: [
    hubLine("Central", "mode-tag--tube-central"),
    hubLine("Northern", "mode-tag--tube-northern"),
    hubLine("DLR", "mode-tag--dlr"),
  ],
  liverpool_street: [
    hubLine("Elizabeth", "mode-tag--elizabeth"),
    hubLine("Central", "mode-tag--tube-central"),
    hubLine("Circle", "mode-tag--tube-circle"),
  ],
  soho: [
    hubLine("Elizabeth", "mode-tag--elizabeth"),
    hubLine("Northern", "mode-tag--tube-northern"),
    hubLine("Central", "mode-tag--tube-central"),
  ],
  mayfair: [
    hubLine("Central", "mode-tag--tube-central"),
    hubLine("Victoria", "mode-tag--tube-victoria"),
    hubLine("Bakerloo", "mode-tag--tube-bakerloo"),
  ],
  canary_wharf: [
    hubLine("Jubilee", "mode-tag--tube-jubilee"),
    hubLine("Elizabeth", "mode-tag--elizabeth"),
    hubLine("DLR", "mode-tag--dlr"),
  ],
  kings_cross: [
    hubLine("Victoria", "mode-tag--tube-victoria"),
    hubLine("Piccadilly", "mode-tag--tube-piccadilly"),
    hubLine("Thameslink", "mode-tag--national_rail-thameslink"),
  ],
  victoria: [
    hubLine("Victoria", "mode-tag--tube-victoria"),
    hubLine("District", "mode-tag--tube-district"),
    hubLine("Circle", "mode-tag--tube-circle"),
  ],
};

/** Return the signature serving transit lines for a preset office hub ID. */
export function getHubLines(hubId: string): readonly HubLineDot[] {
  return Object.hasOwn(HUB_LINES, hubId) ? HUB_LINES[hubId]! : [];
}

/** Format a readable hover tooltip listing a hub and its serving lines. */
export function formatHubLinesTitle(
  hubName: string,
  lines: readonly HubLineDot[],
): string | undefined {
  if (lines.length === 0) return undefined;
  return `${hubName}: ${lines.map((entry) => entry.name).join(", ")}`;
}
