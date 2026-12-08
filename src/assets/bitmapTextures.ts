import { DefaultLoadingManager, Texture } from "three";
import { estimateDecodedImageBytes } from "../diagnostics/resourceEstimates";
import { registerMetricSource } from "../diagnostics/resourceMetricRegistry";
import { createLogger } from "../logger";
import { isKtx2TextureUrl, markTextureSamplerUpdate } from "../textureUtils";
import type { AssetLoadPriority } from "./assetLoadQueue";
import { loadQueuedImage, promoteQueuedImage } from "./imageLoading";
import { PendingRequests } from "./pendingRequests";
import { observeFailedBitmapTexture } from "./bitmapSourceRecovery";
import {
  dtsKtx2TextureUrl,
  loadDtsKtx2Texture,
  promoteDtsKtx2Texture,
  readyDtsKtx2Texture,
} from "./dtsTextureSources";
import {
  bindBitmapSamplerSource,
  DTSTextureSampler,
} from "./dtsTextureSampler";
import { sharedSceneAssets, type SceneAssets } from "./sceneAssets";

const log = createLogger("bitmapTextures");
const cacheKey = {};
const bitmapUrls = new WeakMap<Texture["source"], string>();

/** URL of the native bitmap backing a texture, including after sampler clones. */
export function bitmapTextureUrl(texture: Texture | null): string | undefined {
  return texture?.image
    ? (bitmapUrls.get(texture.source) ?? dtsKtx2TextureUrl(texture))
    : undefined;
}

const pending = new PendingRequests<Texture, Texture>((error) =>
  log.error("Texture callback error: %o", error),
);
let cacheEntries = 0;
let decodedSources = 0;
let estimatedDecodedImageBytes = 0;
let requests = 0;
let cacheHits = 0;
const largestSources: Array<{ width: number; height: number; bytes: number }> =
  [];

registerMetricSource("bitmapTextureCache", () => ({
  cacheEntries,
  pendingEntries: pending.size,
  decodedSources,
  estimatedDecodedImageBytes,
}));
registerMetricSource("textureSourceLoads", () => {
  const values: Record<string, number> = { requests, cacheHits };
  largestSources.forEach((source, index) => {
    values[`largest${index + 1}Width`] = source.width;
    values[`largest${index + 1}Height`] = source.height;
    values[`largest${index + 1}DecodedBytes`] = source.bytes;
  });
  return values;
});

const bitmapOptions: ImageBitmapOptions = {
  // Transparent RGB is also used as an environment mask.
  premultiplyAlpha: "none",
  colorSpaceConversion: "none",
};

async function decodeRasterBitmap(url: string, signal: AbortSignal) {
  // Scene-owned requests can be canceled independently, including when
  // the next scene immediately asks for the same URL.
  const response = await fetch(DefaultLoadingManager.resolveURL(url), {
    signal,
  });
  if (!response.ok)
    throw new Error(`Texture request failed (${response.status}): ${url}`);
  const blob = await response.blob();
  signal.throwIfAborted();
  return createImageBitmap(blob, bitmapOptions);
}

async function loadKtx2Bitmap(
  url: string,
  assets: SceneAssets,
  priority: AssetLoadPriority,
  key: Texture,
) {
  const { signal } = assets;
  try {
    const { loadKtx2Pixels } = await import("./compressedTextures");
    const { data, width, height } = await loadKtx2Pixels(
      url,
      assets,
      priority,
      key,
    );
    signal.throwIfAborted();
    // Bitmap consumers share Source objects, generate custom mips, or draw
    // these pixels into canvases. Preserve their existing image contract.
    const pixels = new ImageData(new Uint8ClampedArray(data), width, height);
    return await createImageBitmap(pixels, bitmapOptions);
  } catch (error) {
    signal.throwIfAborted();
    const { surfaceImageFallback } = await import("../loaders");
    const fallback = surfaceImageFallback(url);
    if (!fallback) throw error;
    return loadQueuedImage(
      fallback,
      () => decodeRasterBitmap(fallback, signal),
      {
        signal,
        priority,
        key,
      },
    );
  }
}

function loadBitmap(
  url: string,
  assets: SceneAssets,
  priority: AssetLoadPriority,
  key: Texture,
  onLoad: (bitmap: ImageBitmap) => void,
  onError: () => void,
): Promise<ImageBitmap> {
  if (isKtx2TextureUrl(url))
    return loadKtx2Bitmap(url, assets, priority, key).then(
      (bitmap) => {
        onLoad(bitmap);
        return bitmap;
      },
      (error: unknown) => {
        onError();
        throw error;
      },
    );
  const { signal } = assets;
  // Keep the queue slot until decoding settles. A late bitmap is closed
  // by the cache owner below instead of publishing it to a retired scene.
  return loadQueuedImage(url, () => decodeRasterBitmap(url, signal), {
    signal,
    priority,
    key,
    onLoad,
    onError,
  });
}

function disposeBitmapTexture(texture: Texture): void {
  cacheEntries--;
  const image = texture.image as ImageBitmap | null;
  if (image) {
    decodedSources--;
    estimatedDecodedImageBytes -= estimateDecodedImageBytes(image) ?? 0;
    image.close();
    texture.image = null;
  }
  texture.dispose();
}

function getCachedBitmapTexture(
  url: string,
  assets: SceneAssets,
  cache: Map<string, Texture>,
): Texture | undefined {
  return (
    cache.get(url) ??
    assets.adoptCached<string, Texture>(cacheKey, url, (texture) =>
      Boolean(texture.image),
    )
  );
}

/** Retain a finished image from the preceding texture scope by its exact URL. */
export function retainBitmapTexture(
  url: string,
  assets: SceneAssets,
  source?: Texture["source"],
): boolean {
  const cache = assets.cache<string, Texture>(cacheKey, disposeBitmapTexture);
  const texture = getCachedBitmapTexture(url, assets, cache);
  return Boolean(texture?.image && (!source || texture.source === source));
}

/** Raise the priority of a queued source without starting another request. */
export function promoteBitmapTexture(
  url: string,
  assets: SceneAssets,
  priority: AssetLoadPriority,
  allowCompressed = false,
): void {
  if (allowCompressed && isKtx2TextureUrl(url)) {
    promoteDtsKtx2Texture(url, assets, priority);
    return;
  }
  const texture = assets
    .cache<string, Texture>(cacheKey, disposeBitmapTexture)
    .get(url);
  if (texture && !texture.image) promoteQueuedImage(texture, priority);
}

/** A cached immediate placeholder; ready cache hits notify synchronously.
 * Shape and particle bitmap decoding deliberately differs from HTML images. */
export function loadBitmapTexture(
  url: string,
  onLoad?: (texture: Texture) => void,
  onError?: (url: string) => void,
  assets: SceneAssets = sharedSceneAssets,
  priority: AssetLoadPriority = "demand",
): Texture {
  const cache = assets.cache<string, Texture>(cacheKey, disposeBitmapTexture);
  requests++;
  let texture = getCachedBitmapTexture(url, assets, cache);
  if (texture) {
    cacheHits++;
    if (texture.image) {
      onLoad?.(texture);
      return texture;
    }
    if (priority !== "speculative") promoteQueuedImage(texture, priority);
  } else {
    texture = new Texture();
    // ImageBitmap ignores UNPACK_FLIP_Y_WEBGL.
    texture.flipY = false;
    cache.set(url, texture);
    cacheEntries++;
  }
  const target = texture;
  pending.request(
    target,
    (resolve, reject) => {
      void loadBitmap(
        url,
        assets,
        priority,
        target,
        (bitmap) => {
          if (assets.disposed) {
            bitmap.close();
            reject(url);
            return;
          }
          decodedSources++;
          const bytes = estimateDecodedImageBytes(bitmap) ?? 0;
          estimatedDecodedImageBytes += bytes;
          largestSources.push({
            width: bitmap.width,
            height: bitmap.height,
            bytes,
          });
          largestSources.sort((a, b) => b.bytes - a.bytes);
          largestSources.length = Math.min(largestSources.length, 5);
          target.image = bitmap;
          bitmapUrls.set(target.source, url);
          target.needsUpdate = true;
          resolve(target);
        },
        () => {
          if (cache.get(url) === target) {
            cache.delete(url);
            cacheEntries--;
          }
          reject(url);
        },
      ).catch(() => {});
    },
    onLoad,
    onError && (() => onError(url)),
  );
  return texture;
}

/** Independent sampler/UV state, backed by a shared bitmap or KTX2 mip chain.
 * A resolver reselects its candidates when the scene's image scope changes. */
export function loadBitmapTextureInstance(
  url: string | (() => readonly string[]),
  onError?: (url: string) => void,
  fallbackUrls: readonly string[] = [],
  assets: SceneAssets = sharedSceneAssets,
  compressed?: { mipmaps: boolean },
): Texture {
  const texture = compressed
    ? new DTSTextureSampler(compressed.mipmaps)
    : new Texture();
  texture.flipY = false;
  const resolveUrls = typeof url === "function" ? url : undefined;
  let disposed = false;
  let selected: readonly string[] | undefined;
  let unsubscribe: (() => void) | undefined;
  const markDisposed = () => {
    disposed = true;
    texture.removeEventListener("dispose", markDisposed);
    unsubscribe?.();
    unsubscribe = undefined;
  };
  texture.addEventListener("dispose", markDisposed);
  function start(candidates: readonly string[], owner: SceneAssets, index = 0) {
    const isCurrent = () =>
      !owner.disposed &&
      (!resolveUrls || (!assets.disposed && owner === assets.textures));
    function load() {
      if (resolveUrls) selected = candidates.slice(0, index + 1);
      const candidate = candidates[index];
      const install = (loaded: Texture) => {
        if (!resolveUrls) texture.removeEventListener("dispose", markDisposed);
        if (disposed || !isCurrent()) return;
        bindBitmapSamplerSource(texture, loaded);
        markTextureSamplerUpdate(texture);
      };
      const failed = (failedUrl: string) => {
        if (!isCurrent()) return;
        if (!disposed && index + 1 < candidates.length) {
          index++;
          load();
          return;
        }
        if (!resolveUrls) texture.removeEventListener("dispose", markDisposed);
        if (!disposed) observeFailedBitmapTexture(texture);
        onError?.(failedUrl);
      };
      if (compressed && isKtx2TextureUrl(candidate)) {
        const ready = readyDtsKtx2Texture(candidate, owner);
        if (ready) install(ready);
        else
          void loadDtsKtx2Texture(candidate, owner)
            .then(install, () => failed(candidate))
            .catch((error: unknown) =>
              log.error("Texture callback error: %o", error),
            );
        return;
      }
      const source = loadBitmapTexture(candidate, install, failed, owner);
      if (!disposed && isCurrent()) bindBitmapSamplerSource(texture, source);
    }
    load();
  }

  if (typeof url === "string") {
    start([url, ...fallbackUrls], assets);
  } else {
    const reload = () => {
      const candidates = [...url()];
      if (candidates.length) start(candidates, assets.textures);
    };
    const resetSource = () => {
      // Three keys GPU storage by the attached Source. Evict it before
      // replacing the Source while keeping this sampler bound to the scene.
      selected = undefined;
      texture.removeEventListener("dispose", markDisposed);
      try {
        texture.dispose();
      } finally {
        texture.addEventListener("dispose", markDisposed);
        texture.version = 0;
        bindBitmapSamplerSource(texture);
      }
    };
    unsubscribe = assets.onTexturesChanged(() => {
      if (disposed) return;
      const owner = assets.textures;
      let candidates: readonly string[];
      try {
        candidates = [...url()];
      } catch (error) {
        resetSource();
        throw error;
      }
      const retain = (candidate: string, source?: Texture["source"]) => {
        if (!compressed || !isKtx2TextureUrl(candidate))
          return retainBitmapTexture(candidate, owner, source);
        const ready = readyDtsKtx2Texture(candidate, owner);
        return !!ready && (!source || ready.source === source);
      };
      const previous = selected;
      const chosen = previous?.at(-1);
      let first = 0;
      if (previous && chosen !== undefined) {
        const index = candidates.indexOf(chosen);
        if (index >= 0) {
          // New candidates and already-decoded recoveries can supersede a
          // loaded fallback. Pending retries do not change the selection.
          const preferred = candidates
            .slice(0, index)
            .findIndex(
              (candidate) => !previous.includes(candidate) || retain(candidate),
            );
          if (preferred >= 0) first = preferred;
          else if (retain(chosen, texture.source)) {
            selected = candidates.slice(0, index + 1);
            return;
          }
        }
      }
      resetSource();
      if (candidates.length) start(candidates, owner, first);
    });
    try {
      reload();
    } catch (error) {
      markDisposed();
      throw error;
    }
  }
  return texture;
}

export function loadBitmapTextureAsync(
  url: string,
  assets: SceneAssets = sharedSceneAssets,
  priority: AssetLoadPriority = "demand",
  allowCompressed = false,
): Promise<Texture> {
  if (allowCompressed && isKtx2TextureUrl(url))
    return loadDtsKtx2Texture(url, assets, priority);
  return new Promise((resolve, reject) => {
    loadBitmapTexture(
      url,
      resolve,
      (failedUrl) =>
        reject(
          new Error(`Failed to load texture: ${failedUrl}`, {
            cause: assets.signal.reason,
          }),
        ),
      assets,
      priority,
    );
  });
}
