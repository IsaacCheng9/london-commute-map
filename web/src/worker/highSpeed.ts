/**
 * Move a trip window's mask up by this many bits to allow high-speed trains.
 * Trains that everyone can use have both masks. Timetables without high-speed
 * trains have only the lower one.
 */
export const HIGH_SPEED_SHIFT = 4;

/** Return whether a ride is on Southeastern's trains to or from St Pancras. */
export function isHighSpeed(ride: { readonly routeName?: string }): boolean {
  return ride.routeName?.startsWith("Southeastern High Speed ") ?? false;
}
