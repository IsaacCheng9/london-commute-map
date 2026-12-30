/** Offset of trip_window_mask in the golden timetable, one byte per trip. */
const WINDOW_MASKS_OFFSET = 95;

/**
 * Read the small timetable shared with the engine, which has two weekday
 * trips, or pass window masks to change when they run. Work with and without
 * a browser environment, like `readStylesCss`.
 */
export async function readGoldenTimetable(
  windowMasks?: readonly [number, number],
): Promise<Uint8Array> {
  const nodeFsModule = "node:fs";
  const nodePathModule = "node:path";
  const nodeUrlModule = "node:url";
  const { readFileSync } = (await import(nodeFsModule)) as {
    readFileSync(path: string): Uint8Array;
  };
  const { dirname, resolve } = (await import(nodePathModule)) as {
    dirname(path: string): string;
    resolve(...segments: string[]): string;
  };
  const { fileURLToPath } = (await import(nodeUrlModule)) as {
    fileURLToPath(url: string): string;
  };
  const bytes = new Uint8Array(
    readFileSync(
      resolve(
        dirname(fileURLToPath(import.meta.url)),
        "../../engine/router-core/tests/golden/timetable.bin",
      ),
    ),
  );
  if (windowMasks) bytes.set(windowMasks, WINDOW_MASKS_OFFSET);
  return bytes;
}
