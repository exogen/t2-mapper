import { Texture, type WebGLRenderer } from "three";
import { estimateDecodedImageBytes } from "../diagnostics/resourceEstimates";
import { registerMetricSource } from "../diagnostics/resourceMetricRegistry";
import { surfaceImageFallback } from "../loaders";
import { isKtx2TextureUrl } from "../textureUtils";
import type { AssetLoadPriority } from "./assetLoadQueue";
import {
  loadHtmlImage,
  loadQueuedImage,
  promoteQueuedImage,
  retainKtx2ColorTexture,
} from "./imageLoading";
import { sharedSceneAssets, type SceneAssets } from "./sceneAssets";

const cacheKey = {};
interface Entry {
  key?: object;
  promise: Promise<Texture>;
  texture?: Texture;
}
let cacheEntries = 0;
let pendingEntries = 0;
let cacheHits = 0;
let skippedUploads = 0;
let decodedSources = 0;
let estimatedDecodedImageBytes = 0;

registerMetricSource("imageTextureCache", () => ({
  cacheEntries,
  pendingEntries,
  cacheHits,
  skippedUploads,
  decodedSources,
  estimatedDecodedImageBytes,
}));

/** Scalar bridge for the view preparation stage; never retains a renderer. */
export function recordSkippedHtmlTextureUpload(): void {
  skippedUploads++;
}

function htmlTextures(assets: SceneAssets): Map<string, Entry> {
  return assets.cache<string, Entry>(cacheKey, (entry) => {
    cacheEntries--;
    const { texture } = entry;
    if (!texture) return;
    decodedSources--;
    estimatedDecodedImageBytes -= estimateDecodedImageBytes(texture.image) ?? 0;
    texture.dispose();
    texture.image = null;
  });
}

function adoptHtmlTexture(url: string, assets: SceneAssets): Entry | undefined {
  return assets.adoptCached<string, Entry>(
    cacheKey,
    url,
    (entry) => !!entry.texture,
  );
}

/** Keep the installed texture resident when its resolved image URL matches. */
export function retainHtmlTexture(url: string, assets: SceneAssets): boolean {
  htmlTextures(assets);
  return !!adoptHtmlTexture(url, assets);
}

/** Reuse the texture selected by loadAssetTexture across texture scopes. */
export function retainAssetTexture(url: string, assets: SceneAssets): boolean {
  if (!isKtx2TextureUrl(url)) return retainHtmlTexture(url, assets);
  const renderer = assets.currentRenderer?.();
  if (renderer && retainKtx2ColorTexture(url, renderer, assets)) return true;
  const fallback = surfaceImageFallback(url);
  return !!fallback && retainHtmlTexture(fallback, assets);
}

/** Share raster view textures per URL with the original HTML decoder defaults.
 * Bitmap textures have independent source ownership and decoder semantics. */
export function loadHtmlTexture(
  url: string,
  assets: SceneAssets = sharedSceneAssets,
  priority: AssetLoadPriority = "demand",
): Promise<Texture> {
  const cache = htmlTextures(assets);
  let entry = cache.get(url) ?? adoptHtmlTexture(url, assets);
  if (!entry) {
    pendingEntries++;
    const forget = () => {
      if (cache.get(url) !== created) return;
      cache.delete(url);
      cacheEntries--;
    };
    const { signal } = assets;
    const key = priority === "critical" ? undefined : {};
    const loadImage = (source: string) =>
      loadQueuedImage(source, () => loadHtmlImage(source, signal), {
        signal,
        onError: forget,
        priority,
        key,
      });
    const image = isKtx2TextureUrl(url)
      ? import("./compressedTextures")
          .then(({ loadKtx2Canvas }) =>
            loadKtx2Canvas(url, assets, priority, key),
          )
          .catch((error: unknown) => {
            signal.throwIfAborted();
            const fallback = surfaceImageFallback(url);
            if (!fallback) throw error;
            return loadImage(fallback);
          })
      : loadImage(url);
    const promise = image
      .then((image) => {
        signal.throwIfAborted();
        const texture = new Texture(image);
        texture.needsUpdate = true;
        created.texture = texture;
        decodedSources++;
        estimatedDecodedImageBytes +=
          estimateDecodedImageBytes(texture.image) ?? 0;
        return texture;
      })
      .catch((error: unknown) => {
        forget();
        throw error;
      })
      .finally(() => {
        pendingEntries--;
      });
    const created: Entry = { key, promise };
    entry = created;
    cache.set(url, created);
    cacheEntries++;
  } else {
    cacheHits++;
    if (!entry.texture && entry.key && priority !== "speculative")
      promoteQueuedImage(entry.key, priority);
  }
  return entry.promise;
}

/** Let render-only consumers keep KTX2 data in a GPU-supported format. */
export function loadAssetTexture(
  url: string,
  assets: SceneAssets = sharedSceneAssets,
  priority: AssetLoadPriority = "demand",
  renderer: WebGLRenderer | undefined = assets.currentRenderer?.(),
): Promise<Texture> {
  if (!isKtx2TextureUrl(url)) return loadHtmlTexture(url, assets, priority);
  return import("./compressedTextures").then(({ loadKtx2ColorTexture }) =>
    loadKtx2ColorTexture(url, renderer, assets, priority, (image) =>
      loadHtmlTexture(image, assets, priority),
    ),
  );
}
