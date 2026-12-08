/**
 * Where game resources live: the manifest's resource entries, the layout of
 * the extracted assets, and resource naming conventions. Pure (no manifest
 * import), so the relay and scripts can resolve entries from a manifest they
 * load themselves.
 */

/** The extracted game assets, relative to the repo root. */
export const ASSET_BASE_DIR = "docs/base";

/** Interior paint roles read synchronously while constructing native DIF surfaces. */
export interface InteriorPaint {
  exteriorFixture?: true;
  rockFamily?: "lush" | "lava" | "badlands";
}

export const ResourceVariant = {
  M4a: "m4a",
  Ktx2: "ktx2",
  Webp: "webp",
} as const;

export type ResourceVariant =
  (typeof ResourceVariant)[keyof typeof ResourceVariant];

/** A generated encoding is named from the exact path of its source file. */
export function resourceVariantPath(
  sourcePath: string,
  variant: ResourceVariant,
) {
  return variant === ResourceVariant.M4a
    ? sourcePath.replace(/\.wav$/i, ".m4a")
    : `${sourcePath}.${variant}`;
}

export function parseResourceVariantPath(
  path: string,
): { sourcePath: string; variant: ResourceVariant } | undefined {
  if (/\.m4a$/i.test(path))
    return {
      sourcePath: path.slice(0, -4) + ".wav",
      variant: ResourceVariant.M4a,
    };
  if (/\.(?:webp|jpe?g|png|gif|bmp)\.ktx2$/i.test(path))
    return { sourcePath: path.slice(0, -5), variant: ResourceVariant.Ktx2 };
  if (/\.(?:jpe?g|png|gif|bmp)\.webp$/i.test(path))
    return { sourcePath: path.slice(0, -5), variant: ResourceVariant.Webp };
}

export type SourceTuple =
  // Same casing as the entry's first-seen path
  | [sourcePath: string]
  // Different casing in this source
  | [sourcePath: string, actualPath: string]
  | [
      sourcePath: string,
      actualPath: string | null,
      metadata: InteriorPaint | ResourceVariant[],
    ];

/**
 * A manifest resource entry: the path's first-seen casing, then a source
 * tuple per source holding it, in layering order. A loose file's source is
 * the empty string. Later VL2s override earlier ones, so the last source
 * wins.
 */
export type ResourceEntry = [firstSeenPath: string, ...SourceTuple[]];

export interface ResourceSource {
  /** VL2 path under `@vl2`, or the empty string for a loose file. */
  source: string;
  /** The resource's path inside the source, with that source's casing. */
  actualPath: string;
  paint?: InteriorPaint;
  variants?: ResourceVariant[];
}

function toResourceSource(
  firstSeenPath: string,
  [source, actualPath, metadata]: SourceTuple,
): ResourceSource {
  return {
    source,
    actualPath: actualPath ?? firstSeenPath,
    ...(Array.isArray(metadata)
      ? { variants: metadata }
      : metadata && { paint: metadata }),
  };
}

/** Every source of a resource entry, in layering order. */
export function resourceSources(entry: ResourceEntry): ResourceSource[] {
  const [firstSeenPath, ...sourceTuples] = entry;
  return sourceTuples.map((tuple) => toResourceSource(firstSeenPath, tuple));
}

/** The last source overrides earlier ones. */
export function winningSource(entry: ResourceEntry): ResourceSource {
  const [firstSeenPath, ...sourceTuples] = entry;
  return toResourceSource(firstSeenPath, sourceTuples[sourceTuples.length - 1]);
}

/**
 * A source file's location relative to the asset root, as both URL and file
 * path: `@vl2/<source>/<path>` inside a VL2, `<path>` for a loose file.
 */
export function sourceFilePath({ source, actualPath }: ResourceSource): string {
  return source ? `@vl2/${source}/${actualPath}` : actualPath;
}

/** The winning source's location relative to the asset root. */
export function winningSourcePath(entry: ResourceEntry): string {
  return sourceFilePath(winningSource(entry));
}

const HD_TEXTURE_ARCHIVES = new Set([
  "yHDTextures2.0.vl2",
  "z_textures/zflags.vl2",
]);

/** The last eligible source in standard-definition mode, if one exists. */
export function standardDefinitionSourcePath([
  firstSeenPath,
  ...sourceTuples
]: ResourceEntry): string | undefined {
  const source = sourceTuples.findLast(
    ([archive]) => !HD_TEXTURE_ARCHIVES.has(archive),
  );
  return source && sourceFilePath(toResourceSource(firstSeenPath, source));
}

/** Resource path of a shape named by a datablock or mission object. */
export function shapeResourcePath(shapeName: string): string {
  return `shapes/${shapeName}`;
}

/** A companion lives alongside its native file, under @<original filename>. */
export function assetCompanionPath(nativePath: string, suffix: string): string {
  const start = nativePath.lastIndexOf("/") + 1;
  const filename = nativePath.slice(start);
  const stem = filename.replace(/\.[^.]+$/, "");
  return `${nativePath.slice(0, start)}@${filename}/${stem}${suffix}`;
}

export const STATIC_SHAPE_BAKE_VERSION = 1;
