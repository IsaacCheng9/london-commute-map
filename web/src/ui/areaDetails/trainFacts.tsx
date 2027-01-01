/** What the trains on a journey are like, with the answer before the rest. */
import type { AreaDetailsView } from "../../app/areaDetails";
import {
  airConditioningNote,
  describeAirConditioning,
  summariseAirConditioning,
} from "../airConditioning";
import { crowdingNote, describeBusiest } from "../crowding";
import type { TextFigure } from "../figure";
import { notes } from "../figureInfo";
import { describeFrequency } from "../trainFrequency";
import { useCrowding } from "../useCrowding";
import { ExplainedRow } from "./explainedRow";
import { capitalise } from "./journeyText";

/** Keep a line under a figure that is on its way, so that less moves later. */
const WAITING: TextFigure = { value: "\u2026", sub: "\u00a0" };

function Fact({
  id,
  label,
  note,
  figure: { value, sub },
}: {
  readonly id: string;
  readonly label: string;
  readonly note: string;
  readonly figure: TextFigure;
}) {
  return (
    <div className="neighbourhood-row" data-train-fact={id}>
      <ExplainedRow label={label} note={note} sub={sub && capitalise(sub)}>
        {value}
      </ExplainedRow>
    </div>
  );
}

export function TrainFacts({ view }: { readonly view: AreaDetailsView }) {
  const { details, trainFrequency: timing } = view;
  const crowding = useCrowding(details, view);
  const airConditioning = describeAirConditioning(details);
  // A single ride has no stops to name, and often nothing else to add.
  const hasPlace = details.ridesRequest?.rides.some(({ from, to }) => from || to);
  return (
    <dl className="neighbourhood-list train-facts">
      {timing !== null && (
        <Fact
          id="frequency"
          label="How often"
          note={notes.frequency}
          figure={
            timing
              ? describeFrequency(timing)
              : { ...WAITING, sub: hasPlace ? WAITING.sub! : "" }
          }
        />
      )}
      <Fact
        id="crowding"
        label="How busy"
        note={crowdingNote}
        figure={
          crowding
            ? {
                value: crowding.band,
                sub: crowding.hop ? describeBusiest(crowding).trim() : "",
              }
            : WAITING
        }
      />
      {airConditioning.length > 0 && (
        <Fact
          id="air"
          label="Air conditioning"
          note={airConditioningNote}
          figure={summariseAirConditioning(airConditioning)}
        />
      )}
    </dl>
  );
}
