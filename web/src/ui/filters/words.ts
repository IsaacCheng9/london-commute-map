import { createInitialAppState, type AppState } from "../../state/appState";

/** What every setting starts as, and goes back to on Reset. */
export const DEFAULTS: AppState = createInitialAppState();

/** Return whether there is nothing to show because routing went wrong. */
export const hasRoutingFailed = ({ routingError, cells }: AppState): boolean =>
  Boolean(routingError) && cells.length === 0;
