import {
  AREA_LIMIT_CHOICES,
  AREA_LIMIT_KEYS,
  describeAreaLimits,
  findLimitColumn,
  limitSchoolRating,
  type AreaLimitKey,
  type AreaLimits,
} from "../map/areaLimits";
import type { AppState } from "../state/appState";
import { explain, notes } from "./figureInfo";
import { describeRating } from "./schoolOptions";

const LABELS: Readonly<Record<AreaLimitKey, string>> = {
  maxPrimary: "Primary school",
  maxSecondary: "Secondary school",
  maxPark: "Sizeable park",
  maxNo2: "Air quality (NO\u2082)",
};

/** Hide areas by nearby schools, parks and air quality. Starts closed. */
export class AreaLimitsSection {
  public readonly root = document.createElement("details");
  private readonly summary = document.createElement("summary");
  private readonly summaryText = document.createElement("span");
  private readonly note = document.createElement("p");
  private readonly selects = new Map<AreaLimitKey, HTMLSelectElement>();
  private limits: AreaLimits = {};

  constructor(change: (limits: AreaLimits) => void) {
    this.root.className = "area-limits";
    const title = document.createElement("span");
    title.className = "area-limits__title";
    title.textContent = "Schools, parks & air";
    this.summaryText.className = "area-limits__summary";
    this.summary.append(title, this.summaryText);
    this.summary.addEventListener("click", (event) => {
      if (this.summary.ariaDisabled === "true") event.preventDefault();
    });

    const grid = document.createElement("div");
    grid.className = "slider-pair";
    for (const key of AREA_LIMIT_KEYS) {
      const field = document.createElement("div");
      field.className = "slider-field";
      const row = document.createElement("div");
      row.className = "slider-row";
      const label = document.createElement("label");
      label.htmlFor = `area-limit-${key}`;
      label.textContent = LABELS[key];
      row.append(label);
      if (key === "maxNo2") explain(row, notes.no2.trim());

      const select = document.createElement("select");
      select.id = label.htmlFor;
      select.className = "time-row__select";
      select.append(
        new Option("Any", ""),
        ...AREA_LIMIT_CHOICES[key].map(
          (value) =>
            new Option(
              key === "maxNo2"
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
      grid.append(field);
    }
    this.note.className = "snap-caption";
    this.root.append(this.summary, grid, this.note);
  }

  public update({
    areaFigures: figures,
    areaLimits: limits,
    schoolKey,
  }: Pick<AppState, "areaFigures" | "areaLimits" | "schoolKey">): void {
    this.limits = limits;
    // Undefined means the data is still loading, so leave the choices usable.
    const unavailable = figures === null;
    if (unavailable) this.root.open = false;
    this.summary.ariaDisabled = String(unavailable);
    this.summaryText.textContent = unavailable
      ? "Not available in this map's data"
      : describeAreaLimits(figures, limits, schoolKey);
    for (const [key, select] of this.selects) {
      const missing = figures && !findLimitColumn(figures, key, schoolKey);
      select.disabled = unavailable || Boolean(missing);
      select.options[0]!.text = select.disabled ? "Not available" : "Any";
      select.value = select.disabled ? "" : String(limits[key] ?? "");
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
