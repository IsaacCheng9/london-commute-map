/** Answer first: the main facts about an area, above all of its figures. */
import type { AreaDetailsView } from "../../app/areaDetails";
import { classNames } from "../comparison/classNames";
import {
  describeCommute,
  describeCost,
  describeLimits,
  type Words,
} from "./answerText";
import type { AreaCosts } from "./figures";
import { LOADING } from "./fold";

function Sentence({ words }: { readonly words: readonly Words[] }) {
  return words.map((part, index) =>
    typeof part === "string" ? (
      part
    ) : (
      <strong key={index}>{part.bold}</strong>
    ),
  );
}

export function Answer({
  view,
  costs,
}: {
  readonly view: AreaDetailsView;
  readonly costs: AreaCosts;
}) {
  const { loading } = view.details;
  const limits = describeLimits(view);
  return (
    <section className="area-answer">
      <p className="area-answer__commute">
        <Sentence words={describeCommute(view)} />
      </p>
      <p className={classNames("area-answer__cost", loading && "loading-mark")}>
        {loading ? LOADING : <Sentence words={describeCost(view, costs)} />}
      </p>
      {limits && (
        <p
          className={classNames(
            "area-answer__limits",
            limits.isMissed === true && "is-missed",
            limits.isMissed === false && "is-met",
          )}
        >
          {limits.text}
        </p>
      )}
    </section>
  );
}
