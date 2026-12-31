/** Buildings other than a railway station, and one stop with no other name. */
const OTHER_STATION =
  /\b(?:Bus|Coach|Fire|Police|Power|Pumping) Station$|^Railway Station$/;

/** Return whether an area is named after a bus stop. */
export const isBusStop = (name = ""): boolean => name.endsWith(" (Bus)");

/** Name an area after its bus stop, without what only suits the stop. */
export function tidyAreaName(name: string): string {
  if (!isBusStop(name)) return name;
  const stop = name.replace(/ \(Bus\)$/, "");
  return OTHER_STATION.test(stop)
    ? stop
    : stop.replace(/ (?:(?:DLR|Rail|Railway|Underground) )?Station$/, "");
}
