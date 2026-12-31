import { parsePounds } from "../state/currentHome";
import { DEFAULT_PARKING_GBP } from "./monthlyCost";

/** Read a typed daily parking price, which must have a value. */
export const parseParkingGbp = (text: string) =>
  parsePounds(text, 100) ?? undefined;

/** Write 7.5 as 7.50, but keep 8 as 8. */
export const formatParkingGbp = (gbp: number) =>
  gbp.toFixed(2).replace(".00", "");

/** Build the box for a daily parking price, shown only while driving is on. */
export function buildParkingRow(onChange: (gbp: number) => void) {
  const root = document.createElement("label");
  root.className = "current-home__row";
  root.innerHTML = `<span>Station parking, \u00a3 a day (0 for a lift)</span><input type="text" inputmode="decimal" autocomplete="off" maxlength="10" class="saved-searches-form__input">`;
  const input = root.querySelector("input")!;
  let shown = DEFAULT_PARKING_GBP;
  const show = () => {
    input.value = formatParkingGbp(shown);
  };
  show();
  input.addEventListener("change", () => {
    const gbp = parseParkingGbp(input.value);
    if (gbp !== undefined) onChange(gbp);
    // Go back to the price in use, so a rejected one never looks accepted.
    show();
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") input.blur();
  });
  return {
    root,
    update(visible: boolean, parkingGbp: number): void {
      root.hidden = !visible;
      // Leave a half-typed price alone when other settings change.
      if (parkingGbp === shown) return;
      shown = parkingGbp;
      show();
    },
  };
}
