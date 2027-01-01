/**
 * Work out what a search box shows and does: what was typed, the places that
 * match, which one is highlighted and what choosing it means. Nothing here
 * touches the page. It keeps the view up to date, and says when that changes.
 */
import {
  asNonEmptyString,
  classifyRemoteQuery,
  fetchNominatimPlaces,
  fetchOutcodePlace,
  fetchPostcodePlace,
  getNominatimWaitMs,
  getRemainingWaitMs,
  noteNominatimRequest,
  remoteCacheKey,
  resolveDefaultNominatimUrl,
  type RemoteQueryKind,
} from "./lookups";
import {
  buildLocalPlaces,
  isDuplicatePlace,
  isRemotePlace,
  matchLocalPlaces,
  mergePlaces,
  type AddedPlace,
  type LocalMatches,
  type LocalPlace,
  type SearchPlace,
} from "./places";

export interface SearchHandlers {
  readonly onInspectPlace: (place: SearchPlace) => void;
  readonly onSetWorkplace: (slot: "A" | "B", place: SearchPlace) => void;
  readonly onAddPlace?: (place: SearchPlace) => void;
  readonly onSetHome?: (place: SearchPlace) => void;
  readonly onAddFlat?: (place: SearchPlace) => void;
}

export interface SearchOptions {
  readonly debounceMs?: number;
  readonly nominatimMinIntervalMs?: number;
  readonly nominatimUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

/** The suggestions under the box, as they were when last open. */
export interface SearchList {
  readonly places: readonly SearchPlace[];
  /** Which place Enter chooses, or -1 for none. */
  readonly activeIndex: number;
  readonly adding: AddedPlace | null;
  readonly coupleMode: boolean;
  /** Say that a search is under way, or found nothing. */
  readonly status?: string;
  /** Offer to search OpenStreetMap, which is never asked while typing. */
  readonly remote?: { readonly query: string; readonly isOnEnter: boolean };
}

export interface SearchView {
  readonly query: string;
  readonly adding: AddedPlace | null;
  readonly feedback: string | null;
  readonly isOpen: boolean;
  readonly list: SearchList;
}

const EMPTY_VIEW: SearchView = {
  query: "",
  adding: null,
  feedback: null,
  isOpen: false,
  list: { places: [], activeIndex: -1, adding: null, coupleMode: false },
};

const POSTCODE_DEBOUNCE_MS = 220;
const NOMINATIM_MIN_INTERVAL_MS = 1000;
const POSTCODE_MIN_INTERVAL_MS = 1000;
const MAX_REMOTE_CACHE_ENTRIES = 64;

/**
 * Suggest known places at once and postcodes after a pause in typing, and
 * search OpenStreetMap only when asked. Every public method that changes what
 * shows must end with updateView(), or the page keeps showing the old view.
 * Only a call to a handler comes after that, as handlers can look at the page.
 */
export class Searcher {
  private readonly customDebounceMs?: number;
  private readonly nominatimMinIntervalMs: number;
  private readonly nominatimUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly remoteCache = new Map<string, readonly SearchPlace[]>();

  private latestView = EMPTY_VIEW;
  private query = "";
  private adding: AddedPlace | null = null;
  private feedback: string | null = null;
  private isOpen = false;
  private localPlaces: readonly LocalPlace[] = buildLocalPlaces();
  private coupleMode = false;
  private results: readonly SearchPlace[] = [];
  /** Whether a known place is likely to be the one typed. */
  private isLikely = false;
  private activeIndex = -1;
  private searching = false;
  private isLoading = false;
  /**
   * What the last Enter still waits for: the stations, an answer from a search,
   * or a choice between several places.
   */
  private entered: "stations" | "answer" | "choice" | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private rateLimitTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPostcodeRequestAt: number | null = null;
  private abortController: AbortController | null = null;
  private inFlightQueryKind: RemoteQueryKind | null = null;
  private pendingOutcodeNominatimFallback = false;
  private requestSeq = 0;

  constructor(
    private readonly handlers: SearchHandlers,
    options: SearchOptions,
    private readonly onChange: () => void,
  ) {
    this.customDebounceMs = options.debounceMs;
    this.nominatimMinIntervalMs =
      options.nominatimMinIntervalMs ?? NOMINATIM_MIN_INTERVAL_MS;
    this.nominatimUrl =
      asNonEmptyString(options.nominatimUrl) ?? resolveDefaultNominatimUrl();
    this.fetchImpl =
      options.fetchImpl ?? ((...args) => globalThis.fetch(...args));
  }

  public get view(): SearchView {
    return this.latestView;
  }

  public updateContext(context: {
    readonly coupleMode: boolean;
    readonly localPlaces?: readonly LocalPlace[];
    /** Whether the map, which brings the stations, is on its way. */
    readonly isLoading?: boolean;
  }): void {
    const {
      coupleMode,
      localPlaces = this.localPlaces,
      isLoading = false,
    } = context;
    const placesChanged = localPlaces !== this.localPlaces;
    this.isLoading = isLoading;
    const canGoOn = this.entered === "stations" && !this.lacksStations;
    if (coupleMode === this.coupleMode && !placesChanged && !canGoOn) return;
    this.coupleMode = coupleMode;
    this.localPlaces = localPlaces;
    const trimmed = this.query.trim();
    if (placesChanged && trimmed) {
      const keepUnselected = this.searching || this.neededSearch !== null;
      this.refreshMergedResults(trimmed, this.results, !keepUnselected);
    }
    if (canGoOn) this.submit();
    else if (this.isOpen) this.updateView();
  }

  /** Whether stations are still loading, so only office areas are known. */
  private get lacksStations(): boolean {
    return (
      this.isLoading &&
      !this.localPlaces.some(({ source }) => source === "station")
    );
  }

  /** Whether the last Enter still waits for a place. */
  public get isWaiting(): boolean {
    return this.entered !== null;
  }

  public setFeedback(message: string | null): void {
    this.feedback = message;
    this.updateView();
  }

  /** Empty the search box, and say what the next chosen result becomes. */
  public clear(adding: AddedPlace | null = null): void {
    this.adding = adding;
    this.query = "";
    this.results = [];
    this.activeIndex = -1;
    this.feedback = null;
    this.close();
    this.updateView();
  }

  /** Empty the search box, but keep what the next chosen result becomes. */
  public startAgain(): void {
    this.clear(this.adding);
  }

  /** Show the suggestions again on returning to the search box. */
  public reopen(): void {
    const trimmed = this.query.trim();
    if (
      this.isOpen ||
      !trimmed ||
      (this.results.length === 0 &&
        !this.searching &&
        !this.canOfferNominatimAction(trimmed))
    ) {
      return;
    }
    this.isOpen = true;
    this.updateView();
  }

  /**
   * Close the suggestions, or stop adding a place. Return which it did, or
   * null if there was nothing to do.
   */
  public dismiss(): "closed" | "cleared" | null {
    // The opening screen always asks for a workplace, so keep asking.
    if (this.adding && this.adding !== "workplace") {
      this.clear();
      return "cleared";
    }
    if (!this.isOpen) return null;
    this.close();
    this.updateView();
    return "closed";
  }

  /** Uncover the opening screen's other choices when Tab moves on to them. */
  public leave(): void {
    if (this.adding !== "workplace" || !this.isOpen) return;
    this.close();
    this.updateView();
  }

  public dispose(): void {
    this.cancelPending();
  }

  public type(query: string): void {
    this.query = query;
    this.feedback = null;
    this.entered = null;
    this.cancelPending();
    this.suggest(query.trim());
    this.updateView();
  }

  /** Move the highlight, or return false if there is nothing to highlight. */
  public moveHighlight(step: 1 | -1): boolean {
    const count = this.results.length;
    if (count === 0) return false;
    this.isOpen = true;
    // Start from the end that the step comes in from if none is highlighted.
    const from = this.activeIndex < 0 && step < 0 ? count : this.activeIndex;
    this.activeIndex = (from + step + count) % count;
    this.updateView();
    return true;
  }

  /** Do what Enter does, or return false if nothing was typed. */
  public submit(): boolean {
    const trimmed = this.query.trim();
    if (!trimmed) return false;

    const isAsking = this.abortController || this.rateLimitTimer !== null;
    if (this.activeIndex < 0 && isAsking) {
      this.entered = "answer";
      if (this.inFlightQueryKind === "outcode") {
        this.pendingOutcodeNominatimFallback = true;
      }
      return true;
    }
    switch (this.enterDoes) {
      case "choose":
        this.choose(this.results[this.activeIndex] ?? this.results[0]!);
        return true;
      case "search":
        this.searchOnline();
        return true;
      case "lookUp":
        this.lookUpPostcode(trimmed);
        return true;
      case "wait":
        this.entered = "stations";
        break;
      case "ask":
        this.entered = "choice";
        this.activeIndex = 0;
        break;
      case "nothing":
      // Say again that nothing matched, in case the list was closed.
    }
    this.isOpen = true;
    this.updateView();
    return true;
  }

  /** What Enter does, which the suggestions must also say. */
  private get enterDoes():
    "choose" | "wait" | "ask" | "search" | "lookUp" | "nothing" {
    if (this.activeIndex >= 0) return "choose";
    const isPlace = classifyRemoteQuery(this.query.trim()) === "place";
    if (isPlace && this.lacksStations) return "wait";
    const isWorkplace = this.adding === "workplace";
    const { neededSearch } = this;
    // Other searches are often for the area that a station is named after.
    if (neededSearch && !(isPlace && isWorkplace && this.isLikely)) {
      return neededSearch;
    }
    if (this.results.length === 0) return "nothing";
    return isWorkplace ? "ask" : "choose";
  }

  /** Search OpenStreetMap for what was typed. */
  public searchOnline(): void {
    this.cancelPending();
    this.entered = "answer";
    // Searching on turns down what was highlighted.
    this.activeIndex = -1;
    this.startNominatimSearch(this.query.trim(), ++this.requestSeq);
  }

  /** Open a place's area, or use the place for what is being added. */
  public choose(place: SearchPlace): void {
    const { adding, handlers } = this;
    if (!adding) {
      this.showChosen(place);
      handlers.onInspectPlace(place);
      return;
    }
    this.clear();
    if (adding === "home") handlers.onSetHome?.(place);
    else if (adding === "flat") handlers.onAddFlat?.(place);
    else if (adding === "workplace") handlers.onSetWorkplace("A", place);
    else handlers.onAddPlace?.(place);
  }

  public chooseWorkplace(slot: "A" | "B", place: SearchPlace): void {
    this.showChosen(place);
    this.handlers.onSetWorkplace(slot, place);
  }

  private showChosen(place: SearchPlace): void {
    this.query = place.label;
    this.feedback = null;
    this.close();
    this.updateView();
  }

  private close(): void {
    this.cancelPending();
    this.searching = false;
    this.entered = null;
    this.isOpen = false;
  }

  private updateView(): void {
    const { query, adding, isOpen } = this;
    const feedback = this.entered === "choice" ? "Which one?" : this.feedback;
    // Keep a closed list as it was. The button just pressed in it still has
    // the focus, which tells the app that the choice came from a search.
    const list = isOpen ? this.describeList() : this.view.list;
    this.latestView = { query, adding, feedback, isOpen, list };
    this.onChange();
  }

  private describeList(): SearchList {
    const { results: places, activeIndex, adding, coupleMode } = this;
    const list = { places, activeIndex, adding, coupleMode };
    if (this.entered === "stations") {
      return { ...list, status: "Loading stations..." };
    }
    if (this.searching) return { ...list, status: "Searching places..." };
    const query = this.query.trim();
    if (this.canOfferNominatimAction(query)) {
      const isOnEnter = this.enterDoes === "search";
      return { ...list, remote: { query, isOnEnter } };
    }
    return places.length > 0
      ? list
      : { ...list, status: "No matching places found." };
  }

  private cancelPending(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.rateLimitTimer !== null) {
      clearTimeout(this.rateLimitTimer);
      this.rateLimitTimer = null;
    }
    this.abortController?.abort();
    this.abortController = null;
    this.inFlightQueryKind = null;
    this.pendingOutcodeNominatimFallback = false;
  }

  private startAbortController(): AbortController {
    this.abortController?.abort();
    this.abortController = new AbortController();
    return this.abortController;
  }

  private hasNominatimCache(trimmed: string): boolean {
    return this.remoteCache.has(remoteCacheKey("place", trimmed));
  }

  private canOfferNominatimAction(trimmed: string): boolean {
    return (
      trimmed.length >= 2 &&
      classifyRemoteQuery(trimmed) !== "postcode" &&
      !this.hasNominatimCache(trimmed)
    );
  }

  private getCachedRemote(key: string): readonly SearchPlace[] | undefined {
    const cached = this.remoteCache.get(key);
    if (cached === undefined) {
      return undefined;
    }
    // Refresh insertion order so eviction drops the least recently used query.
    this.remoteCache.delete(key);
    this.remoteCache.set(key, cached);
    return cached;
  }

  private setCachedRemote(key: string, places: readonly SearchPlace[]): void {
    if (this.remoteCache.has(key)) {
      this.remoteCache.delete(key);
    } else if (this.remoteCache.size >= MAX_REMOTE_CACHE_ENTRIES) {
      const oldestKey = this.remoteCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.remoteCache.delete(oldestKey);
      }
    }
    this.remoteCache.set(key, places);
  }

  /** Suggest what is already known, and look up a postcode after a pause. */
  private suggest(trimmed: string): void {
    this.isOpen = trimmed.length > 0;
    this.searching = false;
    const { places: local, isClear } = this.matchLocal(trimmed);
    const show = (places: readonly SearchPlace[], hasDefault: boolean) => {
      this.results = places;
      this.activeIndex = this.defaultIndex(isClear, hasDefault);
    };
    if (trimmed.length < 2) {
      show(local, true);
      return;
    }

    const kind = classifyRemoteQuery(trimmed);
    const cached = this.getCachedRemote(remoteCacheKey(kind, trimmed));
    if (kind === "place") {
      // Comply with Nominatim usage policy: never auto-query while typing.
      // Show local matches alongside an explicit OpenStreetMap search action.
      show(mergePlaces(local, cached ?? []), cached !== undefined);
      return;
    }

    // Nominatim may have been asked about a postcode area's name before.
    const cachedPlace =
      kind === "outcode"
        ? this.getCachedRemote(remoteCacheKey("place", trimmed))
        : undefined;
    const remote = mergePlaces(cached ?? [], cachedPlace ?? []);
    const isResolved =
      kind === "postcode" || remote.length > 0 || cachedPlace !== undefined;
    show(mergePlaces(local, remote), cached !== undefined && isResolved);
    if (cached !== undefined) return;
    this.searching = true;
    this.schedulePostcodeLookup(trimmed, kind);
  }

  private refreshMergedResults(
    query: string,
    remoteSource: readonly SearchPlace[],
    allowDefaultSelection: boolean,
  ): void {
    const activePlace =
      this.activeIndex >= 0 ? this.results[this.activeIndex] : undefined;
    const { places: local, isClear, isLikely } = this.matchLocal(query);
    const merged = mergePlaces(local, remoteSource.filter(isRemotePlace));
    this.results = merged;
    let nextIndex = activePlace
      ? merged.findIndex((place) => place.id === activePlace.id)
      : -1;
    if (nextIndex < 0 && activePlace) {
      nextIndex = merged.findIndex((place) =>
        isDuplicatePlace(place, activePlace),
      );
    }
    this.activeIndex =
      nextIndex >= 0
        ? nextIndex
        : this.defaultIndex(
            isClear && !this.searching,
            allowDefaultSelection && (isLikely || local.length === 0),
          );
  }

  /**
   * Return which place Enter takes unless another is highlighted. A wrong
   * workplace is worse than a question, so be sure of those.
   */
  private defaultIndex(isClear: boolean, hasDefault: boolean): number {
    const isSure =
      isClear ||
      (this.adding === "workplace" ? this.onlyAnswer !== null : hasDefault);
    return isSure && this.results.length > 0 ? 0 : -1;
  }

  /** The only place that fits, if a search found it. */
  private get onlyAnswer(): SearchPlace | null {
    const [only, ...others] = this.results;
    return only && others.length === 0 && isRemotePlace(only) ? only : null;
  }

  /**
   * Match known places. Once a search online has answered, leave out those that
   * only have the same letters in them, as 'Aldi' isn't Yalding.
   */
  private matchLocal(trimmed: string): LocalMatches {
    const matches = matchLocalPlaces(trimmed, this.localPlaces);
    this.isLikely = matches.isLikely;
    const isLeftOut = !matches.isLikely && this.hasNominatimCache(trimmed);
    return {
      ...matches,
      places: isLeftOut ? [] : matches.places,
      // Don't take an office area while its station may still be loading.
      isClear: matches.isClear && !this.lacksStations,
    };
  }

  private schedulePostcodeLookup(
    query: string,
    kind: "postcode" | "outcode",
  ): void {
    const reqId = ++this.requestSeq;
    const delayMs = this.customDebounceMs ?? POSTCODE_DEBOUNCE_MS;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.runPostcodeLookup(query, kind, reqId, false);
    }, delayMs);
  }

  private async runPostcodeLookup(
    query: string,
    kind: "postcode" | "outcode",
    reqId: number,
    allowNominatimFallback: boolean,
  ): Promise<void> {
    const key = remoteCacheKey(kind, query);
    const cached = this.getCachedRemote(key);
    if (cached !== undefined) {
      if (kind === "outcode" && cached.length === 0 && allowNominatimFallback) {
        this.startNominatimSearch(query, reqId);
        return;
      }
      this.finishWithRemote(query, kind, cached);
      return;
    }

    // Set this before waiting so that Enter can still ask for the fallback.
    this.inFlightQueryKind = kind;

    // Cap postcodes.io at 1 req/s, as the debounce alone still allows several.
    const remainingMs = getRemainingWaitMs(
      this.lastPostcodeRequestAt,
      POSTCODE_MIN_INTERVAL_MS,
    );
    if (remainingMs > 0) {
      this.rateLimitTimer = setTimeout(() => {
        this.rateLimitTimer = null;
        void this.runPostcodeLookup(query, kind, reqId, allowNominatimFallback);
      }, remainingMs);
      return;
    }

    const controller = this.startAbortController();
    this.lastPostcodeRequestAt = performance.now();
    if (kind === "postcode") {
      const remote = await fetchPostcodePlace(
        query,
        this.fetchImpl,
        controller.signal,
      );
      if (controller.signal.aborted || reqId !== this.requestSeq) {
        return;
      }
      this.abortController = null;
      this.inFlightQueryKind = null;
      if (remote !== null) {
        this.setCachedRemote(key, remote);
      }
      this.finishWithRemote(query, "postcode", remote);
      return;
    }

    const outcodeResult = await fetchOutcodePlace(
      query,
      this.fetchImpl,
      controller.signal,
    );
    if (controller.signal.aborted || reqId !== this.requestSeq) {
      return;
    }
    const shouldFallbackToNominatim =
      allowNominatimFallback || this.pendingOutcodeNominatimFallback;
    this.abortController = null;
    this.inFlightQueryKind = null;
    this.pendingOutcodeNominatimFallback = false;

    if (outcodeResult.status === "found") {
      const found = [outcodeResult.place];
      this.setCachedRemote(key, found);
      this.finishWithRemote(query, "outcode", found);
      return;
    }

    if (outcodeResult.status === "error") {
      // Transient HTTP or network error: do not poison cache or fall through.
      this.finishWithRemote(query, "outcode", null);
      return;
    }

    // HTTP 404: genuine non-outcode (e.g. "O2"). Cache empty outcode result
    // and only fall through to Nominatim on explicit submit.
    this.setCachedRemote(key, []);
    if (shouldFallbackToNominatim) {
      this.startNominatimSearch(query, reqId);
      return;
    }
    this.finishWithRemote(query, "outcode", []);
  }

  private startNominatimSearch(query: string, reqId: number): void {
    this.feedback = null;
    this.searching = true;
    this.isOpen = true;
    this.updateView();
    void this.executeNominatimSearch(query, reqId);
  }

  private async executeNominatimSearch(
    query: string,
    reqId: number,
  ): Promise<void> {
    if (reqId !== this.requestSeq) {
      return;
    }
    const placeKey = remoteCacheKey("place", query);
    const cached = this.getCachedRemote(placeKey);
    if (cached !== undefined) {
      this.finishWithRemote(query, "place", cached);
      return;
    }

    // Enforce shared 1 req/s spacing across all search boxes (and
    // re-check after waking in case another box issued a request).
    const remainingMs = getNominatimWaitMs(this.nominatimMinIntervalMs);
    if (remainingMs > 0) {
      this.rateLimitTimer = setTimeout(() => {
        this.rateLimitTimer = null;
        void this.executeNominatimSearch(query, reqId);
      }, remainingMs);
      return;
    }

    const controller = this.startAbortController();
    this.inFlightQueryKind = "place";
    noteNominatimRequest();
    const remote = await fetchNominatimPlaces(
      query,
      this.fetchImpl,
      controller.signal,
      this.nominatimUrl,
    );

    if (controller.signal.aborted || reqId !== this.requestSeq) {
      return;
    }
    this.abortController = null;
    this.inFlightQueryKind = null;
    if (remote !== null) {
      this.setCachedRemote(placeKey, remote);
    }
    this.finishWithRemote(query, "place", remote);
  }

  private finishWithRemote(
    query: string,
    kind: RemoteQueryKind,
    remote: readonly SearchPlace[] | null,
  ): void {
    this.searching = false;
    if (!this.isOpen) {
      return;
    }
    let combinedRemote: readonly SearchPlace[] = remote ?? [];

    if (kind === "place" && classifyRemoteQuery(query) === "outcode") {
      const cachedOutcode = this.remoteCache.get(
        remoteCacheKey("outcode", query),
      );
      if (cachedOutcode && cachedOutcode.length > 0) {
        combinedRemote = mergePlaces(cachedOutcode, combinedRemote);
      }
    } else if (kind === "outcode") {
      const cachedPlace = this.getCachedRemote(remoteCacheKey("place", query));
      if (cachedPlace && cachedPlace.length > 0) {
        combinedRemote = mergePlaces(combinedRemote, cachedPlace);
      }
    }

    if (kind === "place" && remote === null) {
      this.feedback =
        this.adding === "workplace"
          ? "Search isn't working right now. Try a station or postcode."
          : "OpenStreetMap search is unavailable.";
    } else if (remote !== null) {
      this.feedback = null;
    }

    const allowDefaultSelection =
      kind === "outcode"
        ? (remote?.length ?? 0) > 0 || this.hasNominatimCache(query)
        : kind === "place" || remote !== null;
    this.refreshMergedResults(query, combinedRemote, allowDefaultSelection);
    if (this.entered === "answer") {
      const { onlyAnswer } = this;
      if (onlyAnswer && remote !== null) {
        this.choose(onlyAnswer);
        return;
      }
      this.entered = null;
      if (remote !== null && this.enterDoes === "ask") {
        this.entered = "choice";
        this.activeIndex = 0;
      }
    }
    this.updateView();
  }

  /** Which search what was typed still needs, if any. */
  private get neededSearch(): "search" | "lookUp" | null {
    const query = this.query.trim();
    if (query.length < 2) return null;
    const kind = classifyRemoteQuery(query);
    const known = this.remoteCache.get(remoteCacheKey(kind, query));
    if (kind !== "place" && !known) return "lookUp";
    return this.canOfferNominatimAction(query) && !known?.length
      ? "search"
      : null;
  }

  private lookUpPostcode(query: string): void {
    this.cancelPending();
    this.entered = "answer";
    const kind = classifyRemoteQuery(query) as "postcode" | "outcode";
    const reqId = ++this.requestSeq;
    this.feedback = null;
    this.searching = true;
    this.isOpen = true;
    this.updateView();
    void this.runPostcodeLookup(query, kind, reqId, kind === "outcode");
  }
}
