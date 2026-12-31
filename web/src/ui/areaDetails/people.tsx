/** The Who lives nearby section, inside the Neighbourhood group. */
import type { AreaDetailsView } from "../../app/areaDetails";
import { notes } from "../figureInfo";
import { listPeople, summarisePeople } from "../peopleNearby";
import type { Section } from "./fold";

/** Leave the section out until its file arrives, in case that fails. */
export function getPeopleSection({ people }: AreaDetailsView): Section | null {
  const rows = listPeople(people);
  if (!people || rows.length === 0) return null;
  return {
    key: "people",
    title: "Who lives nearby",
    line: summarisePeople(people),
    note: notes.people,
    content: (
      <section className="inspector-section">
        <dl className="neighbourhood-list">
          {rows.map(([key, label, share]) => (
            <div key={key} className="neighbourhood-row" data-people-row={key}>
              <dt className="neighbourhood-row__label">{label}</dt>
              <dd className="neighbourhood-row__value">{share}</dd>
            </div>
          ))}
        </dl>
      </section>
    ),
  };
}
