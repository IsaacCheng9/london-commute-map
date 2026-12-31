import { toSqm, type Flat } from "../state/flats";
import { getRentForBand } from "../worker/types";
import { formatMonthlyGbp } from "./monthlyCost";

const BANDS = [undefined, "1bed", "2bed", "3bed", undefined] as const;

/** Set a flat's rent against the typical one for the same bedrooms. */
export function describeFlatRent(
  { bedrooms }: Flat,
  area: Parameters<typeof getRentForBand>[0] | undefined,
): string {
  if (bedrooms === null) return "Bedrooms not set";
  const size =
    bedrooms === 0 ? "Studio" : `${bedrooms}${bedrooms === 4 ? "+" : ""} bed`;
  const band = BANDS[bedrooms];
  const typical = area && band ? getRentForBand(area, band) : 0;
  return typical > 0
    ? `${size} \u00b7 typically ${formatMonthlyGbp(typical)}`
    : size;
}

/** Name the band behind a column's council tax, and say if nobody chose it. */
export function describeTaxBand(flat: Flat | undefined): string {
  if (!flat) return "Band D";
  const { councilTaxBand } = flat;
  return councilTaxBand ? `Band ${councilTaxBand}` : "Band not set, so Band D";
}

/** Name a flat's band among the parts of its total. */
export const nameTaxBand = (parts: string, flat: Flat | undefined): string =>
  flat
    ? parts.replace("+ council tax", `$& (Band\u00a0${flat.councilTaxBand ?? "D"})`)
    : parts;

/** Work out the rent for each square metre, or return null without a size. */
export function describeFlatSize({ size, sizeUnit, rentGbp }: Flat) {
  if (size === null) return null;
  const sqm = toSqm(size, sizeUnit);
  const sqft = Math.round(sqm / toSqm(1, "sqft")).toLocaleString("en-GB");
  const perSqm = rentGbp / sqm;
  return {
    text: `\u00a3${perSqm.toFixed(2)}`,
    sub: `${Number(sqm.toFixed(1))} m\u00b2 \u00b7 ${sqft} sq ft`,
    rank: perSqm,
  };
}

/** Name a link by its site, so that nobody is sent somewhere unexpected. */
export const getHost = (link: string) =>
  new URL(link).hostname.replace(/^www\./, "");

/** Name the area under a flat's own name, with a button to edit the flat. */
export function buildFlatLine(
  flat: Flat,
  place: string,
  label: string,
  onEdit: () => void,
): HTMLElement {
  const line = document.createElement("div");
  line.className = "comparison-col__flat";
  const area = document.createElement("span");
  area.textContent = place;
  const edit = document.createElement("button");
  edit.type = "button";
  edit.className = "home-link";
  edit.id = `column-${flat.id}`;
  edit.textContent = "Edit";
  edit.setAttribute("aria-label", `Edit ${label}`);
  edit.addEventListener("click", onEdit);
  line.append(area, edit);
  return line;
}
