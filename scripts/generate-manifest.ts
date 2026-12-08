/**
 * Regenerate the resource manifest from `docs/base` (or BASE_DIR). Logs
 * every resource with its sources unless --quiet. With -o, writes the
 * manifest and a sibling dtsShapeMounts.json. --exclude-paths reads a JSON
 * array of paths relative to BASE_DIR for variants awaiting retirement.
 *
 *   npm run build:manifest [-- --quiet]
 */
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { buildManifest, writeAssetIndexes } from "./lib/manifest";

const { values } = parseArgs({
  options: {
    output: { type: "string", short: "o" },
    quiet: { type: "boolean", short: "q", default: false },
    "exclude-paths": { type: "string" },
  },
});

const excludePaths: unknown = values["exclude-paths"]
  ? JSON.parse(await readFile(values["exclude-paths"], "utf8"))
  : [];
if (
  !Array.isArray(excludePaths) ||
  !excludePaths.every((entry) => typeof entry === "string")
) {
  throw new Error("Expected --exclude-paths to contain a JSON array of paths.");
}

const { manifest } = await buildManifest({
  baseDir: process.env.BASE_DIR,
  excludePaths,
  onResource: values.quiet
    ? undefined
    : (_key, [firstSeenPath, ...sourceTuples]) => {
        console.log(
          `${firstSeenPath}${sourceTuples[0][0] ? ` 📦 ${sourceTuples[0][0]}` : ""}${
            sourceTuples.length > 1
              ? sourceTuples
                  .slice(1)
                  .map((tuple) => ` ❗️ ${tuple[0]}`)
                  .join("")
              : ""
          }`,
        );
      },
});

if (values.output) {
  await writeAssetIndexes(manifest, values.output, process.env.BASE_DIR);
}
console.log(
  `${Object.keys(manifest.resources).length} resources, ` +
    `${Object.keys(manifest.missions).length} missions`,
);
