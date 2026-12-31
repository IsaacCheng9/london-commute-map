/** The filters' starting values, and wording that several of them share. */
import { createInitialAppState, type AppState } from "../../state/appState";

/** What every setting starts as, and goes back to on Reset. */
export const DEFAULTS: AppState = createInitialAppState();

/** Return whether there is nothing to show because routing went wrong. */
export const hasRoutingFailed = ({ routingError, cells }: AppState): boolean =>
  Boolean(routingError) && cells.length === 0;

/** Join the parts that apply. */
export const list = (...parts: readonly (string | false)[]): string =>
  parts.filter(Boolean).join(", ");

/** Write "1 flat" or "2 flats", or leave out none. */
export const count = (n: number, name: string): string | false =>
  n > 0 && `${n} ${name}${n === 1 ? "" : "s"}`;
