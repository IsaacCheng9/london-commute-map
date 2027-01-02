/** Offset of trip_window_mask in the golden timetable, one byte per trip. */
const WINDOW_MASKS_OFFSET = 95;

const goldenFileCache = new Map<string, Promise<Uint8Array>>();

async function loadGoldenFile(name: string): Promise<Uint8Array> {
  const nodeFsModule = "node:fs";
  const nodePathModule = "node:path";
  const nodeUrlModule = "node:url";
  const [{ readFileSync }, { dirname, resolve }, { fileURLToPath }] =
    await Promise.all([
      import(nodeFsModule) as Promise<{
        readFileSync(path: string): Uint8Array;
      }>,
      import(nodePathModule) as Promise<{
        dirname(path: string): string;
        resolve(...segments: string[]): string;
      }>,
      import(nodeUrlModule) as Promise<{
        fileURLToPath(url: string): string;
      }>,
    ]);
  return new Uint8Array(
    readFileSync(
      resolve(
        dirname(fileURLToPath(import.meta.url)),
        "../../engine/router-core/tests/golden",
        name,
      ),
    ),
  );
}

/**
 * Read a golden file shared with the engine. Work with and without a browser
 * environment, like `readStylesCss`.
 */
export async function readGoldenFile(name: string): Promise<Uint8Array> {
  let cached = goldenFileCache.get(name);
  if (!cached) {
    cached = loadGoldenFile(name).catch((error) => {
      goldenFileCache.delete(name);
      throw error;
    });
    goldenFileCache.set(name, cached);
  }
  return (await cached).slice();
}

/**
 * Read the small timetable shared with the engine, which has two weekday
 * trips, or pass window masks to change when they run.
 */
export async function readGoldenTimetable(
  windowMasks?: readonly [number, number],
): Promise<Uint8Array> {
  const bytes = await readGoldenFile("timetable.bin");
  if (windowMasks) bytes.set(windowMasks, WINDOW_MASKS_OFFSET);
  return bytes;
}
