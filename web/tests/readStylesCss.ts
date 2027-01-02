const COMMENT_OR_LOCAL_IMPORT =
  /\/\*[\s\S]*?\*\/|^[ \t]*@import\s+(?:url\(\s*)?["'](\.[^"']+)["']\s*\)?[ \t]*;[ \t]*$/gm;

/**
 * Read the stylesheet from disk and recursively inline local `@import` rules
 * in declaration order, as Vitest stubs CSS imports. Module names are
 * variables so that TypeScript does not need Node types.
 */
export async function readStylesCss(entryPath?: string): Promise<string> {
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

  const rootPath =
    entryPath ??
    resolve(dirname(fileURLToPath(import.meta.url)), "../src/styles.css");

  const inlineFile = (filePath: string, stack: string[]): string => {
    const resolvedPath = resolve(filePath);
    if (stack.includes(resolvedPath)) {
      const cycle = [...stack, resolvedPath].join(" -> ");
      throw new Error(`Circular CSS @import detected: ${cycle}`);
    }

    let source: string;
    try {
      source = readFileSync(resolvedPath, "utf8");
    } catch (error) {
      const parent = stack.at(-1);
      const fromNote = parent ? ` (imported from ${parent})` : "";
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Missing CSS file "${resolvedPath}"${fromNote}: ${message}`,
      );
    }

    const nextStack = [...stack, resolvedPath];
    const dir = dirname(resolvedPath);
    return source.replace(
      COMMENT_OR_LOCAL_IMPORT,
      (match, specifier: string | undefined) => {
        if (specifier === undefined) return match;
        const importedPath = resolve(dir, specifier);
        return inlineFile(importedPath, nextStack).replace(/\r?\n$/, "");
      },
    );
  };

  return inlineFile(rootPath, []);
}
