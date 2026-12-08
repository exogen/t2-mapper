import untypedManifest from "./manifest.json";
import {
  ASSET_BASE_DIR,
  assetCompanionPath,
  parseResourceVariantPath,
  resourceSources,
  resourceVariantPath,
  sourceFilePath,
  standardDefinitionSourcePath,
  winningSource,
  winningSourcePath,
  type ResourceEntry,
  type SourceTuple,
} from "./resourcePaths";
import { normalizePath } from "./stringUtils";

/**
 * Manifest format: keys are normalized (lowercased, forward-slash) paths,
 * values are ResourceEntry arrays (see `./resourcePaths`):
 * [firstSeenPath, ...sourceTuples] where each source tuple is either:
 * - [sourcePath] if the file has the same casing as firstSeenPath
 * - [sourcePath, actualPath] if the file has different casing in that source
 * - [sourcePath, actualPath or null, paint] for synchronous DIF paint roles
 * - [sourcePath, actualPath or null, formats] for named derived encodings
 */
const manifest = untypedManifest as unknown as {
  materialColors?: Record<string, number[]>;
  resources: Record<string, ResourceEntry>;
  missions: Record<
    string,
    {
      resourcePath: string;
      displayName: string | null;
      missionTypes: string[];
    }
  >;
};

export function getMaterialColor(key: string) {
  return manifest.materialColors?.[key];
}

export function getResourceKey(resourcePath: string): string {
  return normalizePath(resourcePath).toLowerCase();
}

export function getResourceMap() {
  return manifest.resources;
}

/** Resolve a resource key, including variants recorded on its source. */
export function getResourceEntry(
  resourceKey: string,
): ResourceEntry | undefined {
  const existing = manifest.resources[resourceKey];
  if (existing) return existing;

  const encoding = parseResourceVariantPath(resourceKey);
  if (!encoding) return;
  const { sourcePath, variant } = encoding;
  const original = manifest.resources[sourcePath];
  if (!original) return;
  const sources = resourceSources(original).flatMap(
    ({ source, actualPath, variants }): SourceTuple[] =>
      variants?.includes(variant)
        ? [[source, resourceVariantPath(actualPath, variant)]]
        : [],
  );
  if (sources.length)
    return [resourceVariantPath(original[0], variant), ...sources];
}

function requireResourceEntry(resourceKey: string): ResourceEntry {
  const entry = getResourceEntry(resourceKey);
  if (!entry) throw new Error(`Resource not found in manifest: ${resourceKey}`);
  return entry;
}

/** Find a companion in the selected source, preserving its on-disk spelling. */
export function getAssetCompanionPath(
  sourcePath: string,
  suffix: string,
): string | undefined {
  return getExactSourcePath(assetCompanionPath(sourcePath, suffix));
}

export function getExactSourcePath(companionPath: string): string | undefined {
  const match = getExactSource(companionPath);
  return match && sourceFilePath(match);
}

export function getInteriorPaint(sourcePath: string) {
  return getExactSource(assetCompanionPath(sourcePath, ".render.json"))?.paint;
}

function getExactSource(companionPath: string) {
  const key = getResourceKey(companionPath.replace(/^@vl2\/.*?\.vl2\//i, ""));
  const entry = getResourceEntry(key);
  if (!entry) return;

  const target = getResourceKey(companionPath);
  return resourceSources(entry).find(
    (source) => getResourceKey(sourceFilePath(source)) === target,
  );
}

/**
 * Get the source vl2 archive for a resource (or empty string for loose files).
 * Returns the last/winning source since later vl2s override earlier ones.
 */
export function getSourceAndPath(
  resourceKey: string,
): [sourceName: string, pathInSource: string] {
  const { source, actualPath } = winningSource(
    requireResourceEntry(resourceKey),
  );
  return [source, actualPath];
}

/**
 * Where a resource's winning source lives, relative to the asset root:
 * `@vl2/<source>/<path>` inside a VL2, `<path>` for a loose file.
 */
export function getWinningSourcePath(resourceKey: string): string {
  return winningSourcePath(requireResourceEntry(resourceKey));
}

export function getStandardDefinitionSourcePath(
  resourceKey: string,
): string | undefined {
  const entry = getResourceEntry(resourceKey);
  if (entry) return standardDefinitionSourcePath(entry);
}

/**
 * Given a file path, check the manifest for an exact match (but case insensitive),
 * followed by removing numeric suffixes and certain intermediate directories.
 * Return the normalized resource path that was found.
 *
 * FIXME: Figure out how T2/Torque actually resolves these.
 */
export function getActualResourceKey(resourcePath: string): string {
  const resourceKey = getResourceKey(resourcePath);

  if (getResourceEntry(resourceKey)) {
    return resourceKey;
  }

  // Fallback: try stripping numeric suffixes (e.g., "generator0.png" -> "generator.png")
  const keyWithoutNumber = resourceKey.replace(/\d+(\.(png))$/i, "$1");
  if (getResourceEntry(keyWithoutNumber)) {
    return keyWithoutNumber;
  }

  // // Fallback: try nested texture paths
  // if (resourcePath.startsWith("textures/")) {
  //   for (const key of getResourceList()) {
  //     const stripped = key.replace(
  //       /^(textures\/)((lush|desert|badlands|lava|ice|jaggedclaw|terraintiles)\/)/,
  //       "$1",
  //     );
  //     if (stripped === normalized) {
  //       return manifest.resources[key][0];
  //     }
  //   }
  // }

  throw new Error(`Resource not found in manifest: ${resourcePath}`);
}

export function getResourceList(): string[] {
  return Object.keys(manifest.resources);
}

export const rasterTextureExt = [".webp", ".jpg", ".png", ".gif", ".bmp"];

/**
 * Standard texture file extension loading order:
 *
 * 1. "" (no extension - exact filename match)
 * 2. .ktx2
 * 3. .webp
 * 4. .jpg
 * 5. .png
 * 6. .gif
 * 7. .bmp
 */
export const standardTextureExt = ["", ".ktx2", ...rasterTextureExt];
const imageTextureExt = ["", ...rasterTextureExt];

export function getStandardTextureResourceKey(
  resourcePath: string,
  hdTexturesEnabled = true,
  allowCompressed = true,
): string {
  const key = getResourceKey(resourcePath);
  const baseResourceKey = allowCompressed ? key : key.replace(/\.ktx2?$/, "");
  const extensions = allowCompressed ? standardTextureExt : imageTextureExt;
  for (const ext of extensions) {
    const resourceKey = `${baseResourceKey}${ext}`;
    const entry = getResourceEntry(resourceKey);
    if (entry && (hdTexturesEnabled || standardDefinitionSourcePath(entry))) {
      return resourceKey;
    }
  }
  return baseResourceKey;
}

/**
 * Paletted texture file extension loading order:
 *
 * 1. "" (no extension - exact filename match)
 * 2. .bm8
 * 3. .bmp
 * 4. .jpg
 * 5. .png
 * 6. .gif
 */
// Not used for now!
// const palettedTextureExt = ["", ".bm8", ".bmp", ".jpg", ".png", ".gif"];

export function getLocalFilePath(resourcePath: string): string {
  return `${ASSET_BASE_DIR}/${getWinningSourcePath(getResourceKey(resourcePath))}`;
}

export function getMissionInfo(missionName: string) {
  const missionInfo = manifest.missions[missionName];
  if (!missionInfo) {
    throw new Error(`Mission not found: ${missionName}`);
  }
  return missionInfo;
}

export function hasMission(missionName: string): boolean {
  return missionName in manifest.missions;
}

const missionsByLowerName = new Map(
  Object.keys(manifest.missions).map((key) => [key.toLowerCase(), key]),
);

/**
 * Case-insensitive mission lookup — mission names from the network and
 * demo files are often lowercased (Torque file names are
 * case-insensitive), while manifest keys preserve the original casing.
 */
export function findMissionInfo(
  missionName: string,
): (typeof manifest.missions)[string] | undefined {
  const key = missionsByLowerName.get(missionName.toLowerCase());
  return key ? manifest.missions[key] : undefined;
}

export function getMissionList() {
  return Object.keys(manifest.missions);
}
