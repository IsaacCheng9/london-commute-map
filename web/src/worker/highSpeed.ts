/**
 * Move a trip window's mask up by this many bits to allow high-speed trains.
 * Trains that everyone can use have both masks. Timetables without high-speed
 * trains have only the lower one.
 */
export const HIGH_SPEED_SHIFT = 4;

/**
 * Return whether a ride is on one of Southeastern's trains to or from St
 * Pancras. This includes rides within Kent, which searches that avoid
 * high-speed trains can use too.
 */
export function isHighSpeed(routeName: string | undefined): boolean {
  return routeName?.startsWith("Southeastern High Speed ") ?? false;
}
