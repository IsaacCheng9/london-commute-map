/**
 * Find what takes longest to know about each area shown: the places near it,
 * its last train home, its neighbours and the way to work if a line stops.
 */
import type {
  Backups,
  LastTrainSearch,
  LastTrains,
  NearestPlaces,
  SnapshotExtras,
} from "../worker/types";
import {
  SupersededRequestError,
  type RouterWorkerClient,
} from "../worker/workerClient";
import type { MapTimes } from "./mapTimes";
import { loadPeople, type PeopleLookup } from "./people";
import { getRouteRequest } from "./routeRequest";
import { state } from "./store";

export interface AreaFactsNeeds {
  readonly workerClient: Pick<
    RouterWorkerClient,
    | "dropBackups"
    | "findBackups"
    | "lastTrains"
    | "nearestPlaces"
    | "setWalkSpeed"
  >;
  readonly times: Pick<MapTimes, "isCurrent">;
  readonly getTabledHexIds: () => readonly string[];
  /** Add the facts to the areas on screen, once they arrive. */
  readonly showPlaces: () => void;
  readonly showLastTrains: () => void;
  readonly showPeople: () => void;
  readonly showBackups: () => void;
}

export type AreaFacts = ReturnType<typeof createAreaFacts>;

export function createAreaFacts({
  workerClient,
  times,
  getTabledHexIds,
  showPlaces,
  showLastTrains,
  showPeople,
  showBackups,
}: AreaFactsNeeds) {
  const nearestPlaces = new Map<string, NearestPlaces>();
  let hasPlaces = false;
  let placesRequest = "";
  const lastTrains = new Map<string, LastTrains | undefined>();
  let hasLateTrains = false;
  let lastTrainsRequest = "";
  let people: PeopleLookup | undefined;
  let isLoadingPeople = false;
  const backups = new Map<string, Backups | null>();
  let backupsRequest = "";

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
      ...getTabledHexIds(),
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

  /** Tie an answer to its settings, as for last trains. */
  function getBackupsKey(h3Index: string): string {
    const { walkSpeed, busesReady } = state;
    return JSON.stringify([h3Index, walkSpeed, busesReady, getRouteRequest()]);
  }

  /** Return the ways to work if a line stops, or null if that failed. */
  const getBackups = (h3Index: string) => backups.get(getBackupsKey(h3Index));

  /**
   * Find the ways to work if a line stops, for one area at a time, as the
   * worker only looks for the latest. Start with the open area. Stop looking
   * once nothing on screen needs the answer.
   */
  async function loadBackups(): Promise<void> {
    const { explanation, comparedExplanations } = state;
    const id = getDetailedHexIds().find((id) => {
      const details =
        id === explanation?.h3Index ? explanation : comparedExplanations[id];
      return details?.ridesRequest && getBackups(id) === undefined;
    });
    // The worker stops for a new map, so drop the question until it is drawn.
    const key = id && times.isCurrent() ? getBackupsKey(id) : "";
    if (key === backupsRequest) return;
    if (backupsRequest) workerClient.dropBackups();
    backupsRequest = key;
    if (!id || !key) return;
    try {
      backups.set(key, await workerClient.findBackups(id, getRouteRequest()));
    } catch (error) {
      if (error instanceof SupersededRequestError) return;
      backups.set(key, null);
    }
    backupsRequest = "";
    // Drawing the comparison again asks about its next area.
    showBackups();
  }

  /** Name the places near these areas, without redrawing what is on screen. */
  async function loadNearestPlaces(): Promise<void> {
    void loadLastTrains();
    void loadPeopleOnce();
    void loadBackups();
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
    getBackups,
    loadNearestPlaces,
    /** Note which facts this map's data has. */
    useExtras(extras: SnapshotExtras): void {
      hasPlaces = Boolean(extras.hasPlaces);
      hasLateTrains = Boolean(extras.hasLateTrains);
    },
  };
}
