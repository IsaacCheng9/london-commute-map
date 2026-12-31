// Kept apart from the map's style so that start-up doesn't need MapLibre.
let allowStreetTiles = (): void => {};

/** Settles once the street map may load. */
export const streetTilesAllowed = new Promise<void>((resolve) => {
  allowStreetTiles = resolve;
});

/** Load the street map, which waits so that the first map's data comes sooner. */
export function loadStreetTiles(): void {
  allowStreetTiles();
}
