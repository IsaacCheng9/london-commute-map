/**
 * Read the stylesheet from disk, as Vitest stubs CSS imports. Module names
 * are variables so that TypeScript does not need Node types.
 */
export async function readStylesCss(): Promise<string> {
  const nodeFsModule = "node:fs";
  const nodePathModule = "node:path";
  const nodeUrlModule = "node:url";
  const { readFileSync } = (await import(nodeFsModule)) as {
    readFileSync(path: string, encoding: "utf8"): string;
  };
  const { dirname, resolve } = (await import(nodePathModule)) as {
    dirname(path: string): string;
    resolve(...segments: string[]): string;
  };
  const { fileURLToPath } = (await import(nodeUrlModule)) as {
    fileURLToPath(url: string): string;
  };
  const stylesPath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../src/styles.css",
  );
  return readFileSync(stylesPath, "utf8");
}
