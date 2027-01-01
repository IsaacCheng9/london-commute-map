// Download the live map data, and keep it in memory.
const DATA =
  "https://pub-15b2ed6da2f64416ac40a0756b58b606.r2.dev/snapshots/latest";

const files = {};
/** Download each data file once, so that every version sees the same data. */
export const readData = (name) => (files[name] ??= download(name));

async function download(name, tries = 3) {
  try {
    const response = await fetch(`${DATA}/${name}`);
    // Some data has fewer files, but any other failure is not the site's.
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error(`status ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  } catch (error) {
    if (tries > 1) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      return download(name, tries - 1);
    }
    console.log(`Could not download ${name}: ${error.message}`);
    return process.exit(1);
  }
}
