/** Find the nearest places, last train home and neighbours of each area shown. */
import type {
  LastTrain,
  LastTrainSearch,
  NearestPlaces,
  SnapshotExtras,
} from "../worker/types";
import {
  SupersededRequestError,
  type RouterWorkerClient,
} from "../worker/workerClient";
import { loadPeople, type PeopleLookup } from "./people";
import { state } from "./store";

export interface AreaFactsNeeds {
  readonly workerClient: Pick<
    RouterWorkerClient,
    "lastTrains" | "nearestPlaces" | "setWalkSpeed"
  >;
  readonly getComparedHexIds: () => readonly string[];
  /** Add the facts to the areas on screen, once they arrive. */
  readonly showPlaces: () => void;
  readonly showLastTrains: () => void;
  readonly showPeople: () => void;
}

export type AreaFacts = ReturnType<typeof createAreaFacts>;

export function createAreaFacts({
  workerClient,
  getComparedHexIds,
  showPlaces,
  showLastTrains,
  showPeople,
}: AreaFactsNeeds) {
  const nearestPlaces = new Map<string, NearestPlaces>();
  let hasPlaces = false;
  let placesRequest = "";
  const lastTrains = new Map<string, LastTrain | undefined>();
  let hasLateTrains = false;
  let lastTrainsRequest = "";
  let people: PeopleLookup | undefined;
  let isLoadingPeople = false;

  const getPlaces = (h3Index: string) => nearestPlaces.get(h3Index);
  const getLastTrain = (h3Index: string) =>
    lastTrains.get(getLastTrainKey(h3Index));
  /**
   * Undefined until the file arrives and in demo mode, whose figures are all
   * made up, and empty where too few people live.
   */
  const getPeople = (h3Index: string) =>
    state.engineSource === "demo" ? undefined : people?.(h3Index);

  /** List every area shown, because a new request replaces the last one. */
  function getDetailedHexIds(): readonly string[] {
    return [
      ...(state.explanation ? [state.explanation.h3Index] : []),
      ...(state.comparisonOpen ? getComparedHexIds() : []),
    ];
  }

  function getLastTrainSearch(): LastTrainSearch {
    const { accessMode, maxAccessMins, maxChanges, includeHighSpeed } = state;
    return { pin: state.pinA, accessMode, maxAccessMins, maxChanges, includeHighSpeed };
  }

  /** Tie an answer to its settings, so that an old one is never shown. */
  function getLastTrainKey(h3Index: string): string {
    return JSON.stringify([h3Index, state.walkSpeed, getLastTrainSearch()]);
  }

  /** Find these areas' last trains home, without redrawing the rest. */
  async function loadLastTrains(): Promise<void> {
    const ids = getDetailedHexIds().filter(
      (id) => !lastTrains.has(getLastTrainKey(id)),
    );
    const keys = ids.map(getLastTrainKey);
    const request = keys.join();
    if (!hasLateTrains || !request || request === lastTrainsRequest) return;
    lastTrainsRequest = request;
    try {
      workerClient.setWalkSpeed(state.walkSpeed);
      const found = await workerClient.lastTrains(ids, getLastTrainSearch());
      lastTrainsRequest = "";
      // Drop it if the settings changed meanwhile, as the redraw asks again.
      if (getLastTrainKey(ids[0]!) !== keys[0]) return;
      ids.forEach((id, index) => lastTrains.set(keys[index]!, found[id]));
    } catch (error) {
      // Leave the time out, and ask again the next time a panel is drawn.
      if (!(error instanceof SupersededRequestError)) lastTrainsRequest = "";
      return;
    }
    showLastTrains();
  }

  /** Fetch who lives in every area once, when the first details open. */
  async function loadPeopleOnce(): Promise<void> {
    if (people || isLoadingPeople || state.engineSource === "demo") return;
    if (!getDetailedHexIds().length) return;
    isLoadingPeople = true;
    try {
      people = await loadPeople();
    } catch {
      // Leave the figures out, and ask again the next time a panel is drawn.
      return;
    } finally {
      isLoadingPeople = false;
    }
    showPeople();
  }

  /** Name the places near these areas, without redrawing what is on screen. */
  async function loadNearestPlaces(): Promise<void> {
    void loadLastTrains();
    void loadPeopleOnce();
    const ids = getDetailedHexIds().filter((id) => !nearestPlaces.has(id));
    const request = ids.join();
    if (!hasPlaces || !request || request === placesRequest) return;
    placesRequest = request;
    try {
      const places = await workerClient.nearestPlaces(ids);
      for (const id of ids) nearestPlaces.set(id, places[id] ?? {});
      placesRequest = "";
    } catch (error) {
      // Keep the plain figures, and ask again the next time a panel is drawn.
      if (!(error instanceof SupersededRequestError)) placesRequest = "";
      return;
    }
    showPlaces();
  }

  return {
    getPlaces,
    getLastTrain,
    getPeople,
    loadNearestPlaces,
    /** Note which facts this map's data has. */
    useExtras(extras: SnapshotExtras): void {
      hasPlaces = Boolean(extras.hasPlaces);
      hasLateTrains = Boolean(extras.hasLateTrains);
    },
  };
}
