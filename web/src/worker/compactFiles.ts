/**
 * Bytes to restore in one column, as [start, end, width, back]. Each value is
 * `width` bytes and is stored as its difference from the one `back` bytes
 * before it.
 */
export type CompactStep = readonly [number, number, number, number];

/** How to restore and check a file that also has a smaller, compact copy. */
export interface CompactFile {
  /** SHA-256 of the original file in hexadecimal. */
  readonly sha256: string;
  readonly steps: readonly CompactStep[];
}

/**
 * Turn a compact file back into the original, in place to save memory. Match
 * `restore_bytes` in etl/src/commute_etl/compact.py.
 */
export function restoreCompactBytes(
  bytes: Uint8Array,
  steps: readonly CompactStep[],
): void {
  for (const [start, end, width, back] of steps) {
    // Add byte by byte, as columns can start at odd positions.
    for (let value = start; value < end; value += width) {
      let carry = 0;
      for (let at = value; at < value + width; at += 1) {
        carry += bytes[at]! + bytes[at - back]!;
        bytes[at] = carry;
        carry >>= 8;
      }
    }
  }
}

export async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return Array.from(await sha256(bytes), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}
