/** Choose what else Best match ranks Top areas by, such as quiet streets. */
import {
  ASPECTS,
  ASPECT_KEYS,
  lacksAspect,
  type Aspect,
} from "../../map/areaAspects";
import { Fold, TickBoxes } from "./fields";
import type { FilterProps } from "./view";

export function WhatMatters({ state, handlers }: FilterProps) {
  const { areaFigures, schoolKey, whatMatters } = state;
  const boxes = ASPECT_KEYS.map((key) => {
    const { label, caveat }: Aspect = ASPECTS[key];
    return {
      value: key,
      label: caveat ? (
        <>
          {`${label} `}
          <small>{`\u00b7 ${caveat}`}</small>
        </>
      ) : (
        label
      ),
      // Tick a hidden box too, so that other ticks don't drop it from a link.
      isTicked: whatMatters.includes(key),
      hidden: lacksAspect(areaFigures, key, schoolKey),
    };
  });
  const chosenLabels = ASPECT_KEYS.filter(
    (key) =>
      whatMatters.includes(key) && !lacksAspect(areaFigures, key, schoolKey),
  ).map((key) => ASPECTS[key].label);
  return (
    <section
      className="panel-section what-matters"
      hidden={boxes.every(({ hidden }) => hidden)}
    >
      <Fold
        title="What matters to you?"
        headingTag="h2"
        value={chosenLabels.length > 0 ? `${chosenLabels.length} chosen` : ""}
        line={
          chosenLabels.length > 0 ? chosenLabels.join(", ") : "Ranks Top areas"
        }
      >
        <TickBoxes
          className="what-matters__boxes"
          aria-label="What matters to you?"
          boxes={boxes}
          boxClassName="what-matters__box"
          onTick={(matters) => handlers.onWhatMattersChange?.(matters)}
        />
      </Fold>
    </section>
  );
}
