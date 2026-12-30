import {
  AREA_LIMIT_CHOICES,
  AREA_LIMIT_KEYS,
  findLimitColumn,
  limitSchoolRating,
  type AreaLimitKey,
  type AreaLimits,
} from "../map/areaLimits";
import type { AppState } from "../state/appState";
import { explain, notes } from "./figureInfo";
import { describeRating } from "./schoolOptions";

const LABELS: Readonly<Record<AreaLimitKey, string>> = {
  maxTotal: "Max total cost",
  maxPrimary: "Primary school",
  maxSecondary: "Secondary school",
  maxPark: "Sizeable park",
  maxNo2: "Air quality (NO\u2082)",
};

/** Hide areas by total cost, nearby schools and parks, and air quality. */
export class AreaLimitsSection {
  public readonly root = document.createElement("div");
  private readonly fields = document.createElement("div");
  private readonly note = document.createElement("p");
  private readonly selects = new Map<AreaLimitKey, HTMLSelectElement>();
  private limits: AreaLimits = {};

  constructor(change: (limits: AreaLimits) => void) {
    this.root.className = "area-limits";
    const title = document.createElement("h3");
    title.className = "area-limits__title";
    title.textContent = "Cost, schools, parks & air";

    this.fields.className = "area-limits__fields";
    for (const key of AREA_LIMIT_KEYS) {
      const field = document.createElement("div");
      field.className = "slider-field";
      field.dataset.areaLimit = key;
      const row = document.createElement("div");
      row.className = "slider-row";
      const label = document.createElement("label");
      label.htmlFor = `area-limit-${key}`;
      label.textContent = LABELS[key];
      row.append(label);
      if (key === "maxTotal") explain(row, notes.areaTotal);
      if (key === "maxNo2") explain(row, notes.no2);

      const select = document.createElement("select");
      select.id = label.htmlFor;
      select.className = "time-row__select";
      select.append(
        new Option("Any", ""),
        ...AREA_LIMIT_CHOICES[key].map(
          (value) =>
            new Option(
              key === "maxTotal"
                ? `Up to \u00a3${value.toLocaleString("en-GB")}/mo`
                : key === "maxNo2"
                  ? `Up to ${value} \u00b5g/m\u00b3`
                  : `Within ${value} min walk`,
              String(value),
            ),
        ),
      );
      select.addEventListener("change", () => {
        const { [key]: _, ...others } = this.limits;
        change(
          select.value ? { ...others, [key]: Number(select.value) } : others,
        );
      });
      this.selects.set(key, select);
      field.append(row, select);
      this.fields.append(field);
    }
    this.note.className = "snap-caption";
    this.root.append(title, this.fields, this.note);
  }

  public update({
    areaFigures: figures,
    areaLimits: limits,
    schoolKey,
  }: Pick<AppState, "areaFigures" | "areaLimits" | "schoolKey">): void {
    this.limits = limits;
    // Undefined means the data is still loading, so leave the choices usable.
    const unavailable = figures === null;
    this.fields.hidden = unavailable;
    for (const [key, select] of this.selects) {
      const missing = figures && !findLimitColumn(figures, key, schoolKey);
      select.disabled = unavailable || Boolean(missing);
      // Say when a link's limit has no effect, as the choice itself is cleared.
      select.options[0]!.text = !select.disabled
        ? "Any"
        : limits[key] === undefined
          ? "Not available"
          : "Limit not available";
      select.value = select.disabled ? "" : String(limits[key] ?? "");
    }
    if (unavailable) {
      this.note.textContent = "Not available in this map's data";
      return;
    }
    const hasSchoolLimit =
      !this.selects.get("maxPrimary")!.disabled ||
      !this.selects.get("maxSecondary")!.disabled;
    const rating = figures
      ? limitSchoolRating(figures, schoolKey)
      : schoolKey.split("_")[0]!;
    this.note.textContent = `${hasSchoolLimit ? `Minimum school rating: ${describeRating(rating)}. Change it beside the school figure in any area's details. ` : ""}Areas without a figure are hidden.${this.selects.get("maxPark")!.disabled ? "" : " Outside London many parks are missing from the data, so a park limit hides too much there."}`;
  }
}
