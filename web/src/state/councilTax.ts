/** A home's council tax band. */
export type CouncilTaxBand = keyof typeof NINTHS;

/**
 * Each band's bill in ninths of its council's Band D bill, in England.
 *
 * Source: Local Government Finance Act 1992, section 5(1):
 * https://www.legislation.gov.uk/ukpga/1992/14/section/5
 */
const NINTHS = { A: 6, B: 7, C: 8, D: 9, E: 11, F: 13, G: 15, H: 18 } as const;

export const COUNCIL_TAX_BANDS = Object.keys(NINTHS) as CouncilTaxBand[];

/** Read a stored or chosen band, or null when there is none to trust. */
export function parseCouncilTaxBand(value: unknown): CouncilTaxBand | null {
  return COUNCIL_TAX_BANDS.find((band) => band === value) ?? null;
}

/** Return the yearly bill for a flat's own band, or for Band D without one. */
export function getCouncilTaxGbp(area?: {
  readonly flatTaxBand?: CouncilTaxBand | null;
  readonly neighbourhood?: { readonly councilTaxBandDGbp?: number };
}): number | undefined {
  const bandD = area?.neighbourhood?.councilTaxBandDGbp;
  return bandD && (bandD * NINTHS[area?.flatTaxBand ?? "D"]) / NINTHS.D;
}
