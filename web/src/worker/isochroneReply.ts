import type { HexCommuteCell, IsochroneResponse } from "./types";

type Field = keyof HexCommuteCell;
type Value = HexCommuteCell[Field];

export interface PackedIsochrone {
  readonly type: "ISOCHRONE_RESULT";
  readonly payload: Omit<IsochroneResponse, "cells">;
  readonly fields: readonly (readonly Field[])[];
  readonly values: readonly Value[];
}

/** Share each list of field names within one reply, keeping values in row order. */
export function packIsochrone({
  cells,
  ...payload
}: IsochroneResponse): PackedIsochrone {
  const layouts: Field[][] = [];
  const fields: Field[][] = [];
  const values: Value[] = [];
  for (const cell of cells) {
    // Keep absent fields distinct from fields set to undefined or null.
    const keys = Object.keys(cell) as Field[];
    const layout = layouts.find(
      (other) =>
        other.length === keys.length &&
        keys.every((key, i) => key === other[i]),
    );
    // Structured clone copies a shared array just once. The engines produce
    // only a few layouts, even when stations and crime rates vary by area.
    if (!layout) layouts.push(keys);
    fields.push(layout ?? keys);
    for (const key of keys) values.push(cell[key]);
  }
  return { type: "ISOCHRONE_RESULT", payload, fields, values };
}

/** Restore the original cell objects before resolving the client request. */
export function unpackIsochrone({
  payload,
  fields,
  values,
}: PackedIsochrone): IsochroneResponse {
  let offset = 0;
  const cells = fields.map((keys) => {
    const cell: Partial<Record<Field, Value>> = {};
    for (const key of keys) cell[key] = values[offset++];
    return cell as HexCommuteCell;
  });
  return { ...payload, cells };
}

/**
 * Extract only the h3Index column from a packed reply without allocating cell
 * objects, used when registering geometry from a superseded isochrone.
 */
export function extractPackedH3Indexes({
  fields,
  values,
}: PackedIsochrone): string[] {
  const out = new Array<string>(fields.length);
  let offset = 0;
  for (let i = 0; i < fields.length; i++) {
    const keys = fields[i]!;
    const h3Pos = keys.indexOf("h3Index");
    out[i] = h3Pos >= 0 ? (values[offset + h3Pos] as string) : "";
    offset += keys.length;
  }
  return out;
}
