/** Choose what else Best match ranks Top areas by, such as quiet streets. */
import {
  ASPECTS,
  ASPECT_KEYS,
  lacksAspect,
  type Aspect,
} from "../../map/areaAspects";
import { TickBoxes } from "./fields";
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
  return (
    <section
      className="panel-section what-matters"
      hidden={boxes.every(({ hidden }) => hidden)}
    >
      <div className="panel-section__row">
        <h2 id="what-matters-title" className="panel-section__title">
          What matters to you?
        </h2>
        <span className="snap-caption">Ranks Top areas</span>
      </div>
      <TickBoxes
        className="what-matters__boxes"
        aria-labelledby="what-matters-title"
        boxes={boxes}
        boxClassName="what-matters__box"
        onTick={(matters) => handlers.onWhatMattersChange?.(matters)}
      />
    </section>
  );
}
