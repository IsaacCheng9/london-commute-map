import {
  ASPECTS,
  ASPECT_KEYS,
  lacksAspect,
  type Aspect,
  type AspectKey,
} from "../map/areaAspects";
import type { AppState } from "../state/appState";

function describeBox(key: AspectKey): string {
  const { label, caveat }: Aspect = ASPECTS[key];
  const hint = caveat ? ` <small>\u00b7 ${caveat}</small>` : "";
  return `<label class="what-matters__box"><input type="checkbox" value="${key}"><span>${label}${hint}</span></label>`;
}

/** Build a tick box for each thing that Best match can also rank areas by. */
export function buildWhatMatters(
  onChange: (matters: readonly AspectKey[]) => void,
) {
  const root = document.createElement("section");
  root.className = "panel-section what-matters";
  root.innerHTML = `
    <div class="panel-section__row">
      <h2 id="what-matters-title" class="panel-section__title">What matters to you?</h2>
      <span class="snap-caption">Ranks Top areas</span>
    </div>
    <div class="what-matters__boxes" role="group" aria-labelledby="what-matters-title">
      ${ASPECT_KEYS.map(describeBox).join("")}
    </div>`;
  const boxes = [...root.querySelectorAll("input")];
  root.addEventListener("change", () =>
    onChange(ASPECT_KEYS.filter((_, i) => boxes[i]!.checked)),
  );
  return {
    root,
    update({
      areaFigures,
      schoolKey,
      whatMatters,
    }: Pick<AppState, "areaFigures" | "schoolKey" | "whatMatters">): void {
      ASPECT_KEYS.forEach((key, i) => {
        const box = boxes[i]!;
        // Tick a hidden box too, so that other ticks don't drop it from a link.
        box.checked = whatMatters.includes(key);
        box.parentElement!.hidden = lacksAspect(areaFigures, key, schoolKey);
      });
      root.hidden = boxes.every((box) => box.parentElement!.hidden);
    },
  };
}
