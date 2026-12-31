/** The places someone keeps: their home, flats and quick trips. */
import { CurrentHomeSection } from "../currentHomeSection";
import { FlatsSection } from "../flatsSection";
import type { OptionGroup } from "./options";
import { QuickTrips } from "./quickTrips";
import type { FilterProps } from "./view";
import { count } from "./words";

function PlaceControls(props: FilterProps) {
  const { state, flats, handlers } = props;
  return (
    <>
      <CurrentHomeSection
        home={state.home}
        isOffMap={state.homeDetails === "off-map"}
        onSearch={() => handlers.onStartSetHome?.()}
        onChange={(home) => handlers.onHomeChange?.(home)}
      />
      {flats && handlers.flats && (
        <FlatsSection store={flats} {...handlers.flats} />
      )}
      <QuickTrips {...props} />
    </>
  );
}

export const places: OptionGroup = {
  title: "Home, flats and quick trips",
  settings: [
    // Reset keeps the home and flats, so they don't count as changes.
    { describe: ({ state }) => (state.home ? "Home set" : "No home set") },
    { describe: ({ flats }) => count(flats?.flats.length ?? 0, "flat") },
    {
      countChanged: (state) => state.quickTripPlaces.length > 0,
      describe: ({ state }) =>
        count(state.quickTripPlaces.length, "quick trip"),
    },
  ],
  Controls: PlaceControls,
};
