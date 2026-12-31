/** Read and write the daily price of parking at a station. */
import { parsePounds } from "../state/currentHome";

/** Read a typed daily parking price, which must have a value. */
export const parseParkingGbp = (text: string) =>
  parsePounds(text, 100) ?? undefined;

/** Write 7.5 as 7.50, but keep 8 as 8. */
export const formatParkingGbp = (gbp: number) =>
  gbp.toFixed(2).replace(".00", "");
