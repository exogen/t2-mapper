import { selectHdTexturesEnabled } from "./graphicsSettings";
import { parseImageFileList } from "./imageFileList";
import { createLogger } from "./logger";
import {
  getActualResourceKey,
  getAssetCompanionPath,
  getInteriorPaint,
  getExactSourcePath,
  getMissionInfo,
  getResourceEntry,
  getResourceKey,
  getStandardDefinitionSourcePath,
  getStandardTextureResourceKey,
  getWinningSourcePath,
  rasterTextureExt,
  standardTextureExt,
} from "./manifest";
import { parseMissionScript } from "./mission";
import {
  parseResourceVariantPath,
  ResourceVariant,
  resourceVariantPath,
  shapeResourcePath,
  winningSourcePath,
} from "./resourcePaths";
import { settingsStore } from "./state/settingsStore";
import { normalizePath } from "./stringUtils";
import { parseTerrainBuffer, type TerrainFile } from "./terrain";

const log = createLogger("loaders");

export type { TerrainFile };

export const RESOURCE_ROOT_URL =
  process.env.GAME_ASSETS_BASE_URL ?? `${process.env.BASE_PATH ?? "/"}base/`;
export const FALLBACK_TEXTURE_URL = `${process.env.BASE_PATH}white.png`;
const rasterAssetExtension = /\.(?:webp|jpe?g|png|gif|bmp)$/i;

export function getUrlForPath(
  resourcePath: string,
  fallbackUrl?: string,
  hdTexturesEnabled = true,
) {
  try {
    const resourceKey = getActualResourceKey(resourcePath);
    const sourcePath = hdTexturesEnabled
      ? getWinningSourcePath(resourceKey)
      : getStandardDefinitionSourcePath(resourceKey);
    if (sourcePath === undefined)
      throw new Error(`No standard-definition source for ${resourcePath}`);
    return `${RESOURCE_ROOT_URL}${sourcePath}`;
  } catch (error) {
    if (!fallbackUrl) throw error;
    log.warn('Resource "%s" not found — rendering fallback', resourcePath);
    return fallbackUrl;
  }
}

export function interiorToUrl(name: string) {
  return getUrlForPath(`interiors/${name}`);
}

export function shapeToUrl(name: string) {
  return getUrlForPath(shapeResourcePath(name));
}

function getTextureUrlForPath(
  resourcePath: string,
  fallbackUrl?: string,
  hdTexturesEnabled = selectHdTexturesEnabled(settingsStore.getState()),
  allowCompressed = true,
): string {
  const url = getUrlForPath(
    getStandardTextureResourceKey(
      resourcePath,
      hdTexturesEnabled,
      allowCompressed,
    ),
    fallbackUrl,
    hdTexturesEnabled,
  );
  return preferredTextureUrl(url, allowCompressed);
}

export function terrainTextureToUrl(name: string) {
  name = name.replace(/^terrain\./, "");
  return getTextureUrlForPath(`textures/terrain/${name}`, FALLBACK_TEXTURE_URL);
}

export function iflTextureToUrl(name: string, iflPath: string) {
  // Paths inside IFL files are relative to the IFL file, so we need to prepend
  // the IFL's dir (if any) to the parsed paths.
  const pathParts = normalizePath(iflPath).split("/");
  const iflDir =
    pathParts.length > 1 ? pathParts.slice(0, -1).join("/") + "/" : "";
  return getTextureUrlForPath(`${iflDir}${name}`, FALLBACK_TEXTURE_URL);
}

export function textureToUrl(
  name: string,
  fallbackUrl: string | null = FALLBACK_TEXTURE_URL,
): string {
  return getTextureUrlForPath(`textures/${name}`, fallbackUrl ?? undefined);
}

/** Texture URL for native images and canvas drawing. */
export function textureImageToUrl(name: string): string {
  return getTextureUrlForPath(
    `textures/${name}`,
    FALLBACK_TEXTURE_URL,
    undefined,
    false,
  );
}

/** Exact optional resource lookup with normal archive precedence. */
export function optionalResourceUrl(path: string): string | undefined {
  const entry = getResourceEntry(getResourceKey(path));
  if (entry) return `${RESOURCE_ROOT_URL}${winningSourcePath(entry)}`;
}

/** A physical path inside a specific archive or the loose asset directory. */
export function exactResourceUrl(sourcePath: string): string | undefined {
  const path = getExactSourcePath(sourcePath);
  if (path) return RESOURCE_ROOT_URL + path;
}

function textureSourcePath(url: string): string | undefined {
  if (url.startsWith(RESOURCE_ROOT_URL))
    return url.slice(RESOURCE_ROOT_URL.length).split(/[?#]/, 1)[0];
}

function sameSourceRasterUrl(path: string, allowWebp: boolean) {
  const stem = path.replace(/\.[^./]+$/, "");
  for (const extension of rasterTextureExt) {
    if (extension === ".webp" && !allowWebp) continue;
    const candidate = exactResourceUrl(stem + extension);
    if (candidate) return candidate;
  }
}

/** Choose another encoding of the resolved texture without changing archives. */
export function preferredTextureUrl(
  sourceUrl: string,
  allowCompressed = true,
): string {
  const path = textureSourcePath(sourceUrl);
  if (!path) return sourceUrl;
  const { loadKtx2Textures, loadWebpTextures } = settingsStore.getState();
  const preferKtx2 =
    allowCompressed && loadKtx2Textures && standardTextureExt.includes(".ktx2");
  if (/\.ktx2$/i.test(path))
    return preferKtx2
      ? sourceUrl
      : (surfaceImageFallback(sourceUrl) ?? sourceUrl);

  const webp = /\.webp$/i.test(path);
  const original = webp ? generatedTextureOriginalUrl(sourceUrl) : undefined;
  const rasterPath = (original && textureSourcePath(original)) || path;
  if (preferKtx2 && rasterAssetExtension.test(rasterPath)) {
    const generated = exactResourceUrl(
      resourceVariantPath(rasterPath, ResourceVariant.Ktx2),
    );
    if (generated) return generated;
  }
  if (webp) {
    if (!loadWebpTextures) {
      const alternate = original ?? sameSourceRasterUrl(path, false);
      if (alternate) return preferredTextureUrl(alternate, allowCompressed);
    }
    return sourceUrl;
  }
  if (loadWebpTextures && rasterAssetExtension.test(path)) {
    return (
      exactResourceUrl(resourceVariantPath(path, ResourceVariant.Webp)) ??
      sourceUrl
    );
  }
  return sourceUrl;
}

/** Optional texture with a known source, usually consumed as a raster image. */
export function optionalTextureUrl(path: string, allowCompressed = false) {
  const url = optionalResourceUrl(path);
  if (url) return preferredTextureUrl(url, allowCompressed);
}

function generatedTextureOriginalUrl(url: string): string | undefined {
  const path = textureSourcePath(url);
  if (!path) return;
  const encoding = parseResourceVariantPath(path);
  if (
    encoding?.variant === ResourceVariant.Ktx2 ||
    encoding?.variant === ResourceVariant.Webp
  ) {
    return exactResourceUrl(encoding.sourcePath);
  }
}

/** Keep material lookup tied to the source art across encoding choices. */
export function originalTextureUrl(url: string): string {
  return generatedTextureOriginalUrl(url) ?? url;
}

/** The companion must come from the same archive or loose source as the selected file. */
export function assetCompanionUrl(
  sourceUrl: string,
  suffix: string,
): string | undefined {
  const sourcePath = textureSourcePath(originalTextureUrl(sourceUrl));
  if (!sourcePath) return;
  const companionPath = getAssetCompanionPath(sourcePath, suffix);
  if (companionPath) return `${RESOURCE_ROOT_URL}${companionPath}`;
}

/** Keep a companion with the art that declared it when swapping encodings. */
export function textureCompanionUrl(sourceUrl: string, suffix: string) {
  const url = assetCompanionUrl(sourceUrl, suffix);
  if (url) return preferredTextureUrl(url, false);
}

export function interiorPaintForUrl(url: string) {
  if (!url) return;
  const sourcePath = textureSourcePath(originalTextureUrl(url));
  if (sourcePath) return getInteriorPaint(sourcePath);
}

export function renderProfileUrl(sourceUrl: string): string | undefined {
  return assetCompanionUrl(sourceUrl, ".render.json");
}

/** Select a complete companion before any request for the classic asset. */
export function modernShapeUrl(sourceUrl: string): string | undefined {
  if (!/\.dts$/i.test(sourceUrl)) return;
  const companion = assetCompanionUrl(sourceUrl, ".glb");
  // Version the baked content independently of its metadata schema.
  if (companion) return `${companion}?shape=3`;
}

export type SurfaceMapKind = "normal" | "orm" | "roughness";

/** An optional linear-data map paired with the albedo the renderer selected. */
export function surfaceMapUrl(
  albedo: string,
  kind: SurfaceMapKind,
): string | undefined {
  return surfaceCompanionUrl(albedo, "." + kind);
}

export function surfaceCompanionUrl(
  albedo: string,
  prefix: string,
): string | undefined {
  const url =
    assetCompanionUrl(albedo, prefix + ".ktx2") ??
    assetCompanionUrl(albedo, prefix + ".webp") ??
    assetCompanionUrl(albedo, prefix + ".png");
  if (url) return preferredTextureUrl(url);
}

/** Image alternative from exactly the same source as the encoded data map. */
export function surfaceImageFallback(url: string): string | undefined {
  const path = textureSourcePath(url);
  if (!path || !/\.ktx2$/i.test(path)) return;
  const original = generatedTextureOriginalUrl(url);
  if (original) return preferredTextureUrl(original, false);
  return (
    sameSourceRasterUrl(path, settingsStore.getState().loadWebpTextures) ??
    exactResourceUrl(path.slice(0, -5) + ".webp")
  );
}

/** Native image URL in `textures/gui/`, or null when we don't ship it. */
export function guiTextureToUrl(
  name: string,
  hdTexturesEnabled?: boolean,
): string | null {
  try {
    return getTextureUrlForPath(
      `textures/gui/${name}`,
      undefined,
      hdTexturesEnabled,
      false,
    );
  } catch {
    return null;
  }
}

export function audioToUrl(fileName: string) {
  // AudioProfile filenames from datablocks may omit the .wav extension
  // (e.g. "fx/armor/thrust"). Torque tries extensions automatically.
  const withExt = /\.\w+$/.test(fileName) ? fileName : `${fileName}.wav`;
  const url = getUrlForPath(`audio/${withExt}`);
  if (!/\.wav$/i.test(url)) return url;
  const sourcePath = url.slice(RESOURCE_ROOT_URL.length);
  const converted = resourceVariantPath(sourcePath, ResourceVariant.M4a);
  return exactResourceUrl(converted) ?? url;
}

export async function loadDetailMapList(name: string, signal?: AbortSignal) {
  const url = getUrlForPath(`textures/${name}`);
  const res = await fetch(url, { signal });
  if (!res.ok) {
    throw new Error(`Failed to fetch ${name}: ${res.status} ${res.statusText}`);
  }
  const text = await res.text();
  return text
    .split(/(?:\r\n|\r|\n)/)
    .map((line) => {
      line = line.trim();
      if (!line.startsWith(";")) {
        return line;
      }
    })
    .filter(Boolean);
}

export async function loadMission(name: string, signal?: AbortSignal) {
  const missionInfo = getMissionInfo(name);
  const res = await fetch(getUrlForPath(missionInfo.resourcePath), { signal });
  const script = await res.text();
  signal?.throwIfAborted();
  return parseMissionScript(script);
}

export async function loadTerrain(fileName: string, signal?: AbortSignal) {
  const url = getUrlForPath(`terrains/${fileName}`);
  log.debug("Fetching terrain: %s", url);
  const res = await fetch(url, { signal });
  if (!res.ok) {
    throw new Error(
      `[loadTerrain] Failed to fetch ${url}: ${res.status} ${res.statusText}`,
    );
  }
  const terrainBuffer = await res.arrayBuffer();
  signal?.throwIfAborted();
  log.debug("Loaded terrain %s: %d bytes", fileName, terrainBuffer.byteLength);
  return parseTerrainBuffer(terrainBuffer);
}

export async function loadImageFrameList(
  iflPath: string,
  signal?: AbortSignal,
) {
  const url = getUrlForPath(iflPath);
  const res = await fetch(url, { signal });
  const source = await res.text();
  signal?.throwIfAborted();
  return parseImageFileList(source);
}
