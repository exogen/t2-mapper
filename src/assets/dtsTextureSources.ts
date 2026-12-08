import type { Texture, WebGLRenderer } from "three";
import { surfaceImageFallback } from "../loaders";
import type { AssetLoadPriority } from "./assetLoadQueue";
import {
  loadBitmapTextureAsync,
  promoteBitmapTexture,
  retainBitmapTexture,
} from "./bitmapTextures";
import { promoteQueuedImage } from "./imageLoading";
import type { SceneAssets } from "./sceneAssets";

interface DtsTextureSource {
  priority: AssetLoadPriority;
  promise: Promise<Texture>;
  texture?: Texture;
  fallback?: string;
}

const rgbaCacheKey = {};
const rendererCacheKeys = new WeakMap<WebGLRenderer, object>();
const sourceUrls = new WeakMap<Texture["source"], string>();

/** Source identity survives a sampler copy for render profile resolution. */
export function dtsKtx2TextureUrl(texture: Texture | null): string | undefined {
  return texture?.image ? sourceUrls.get(texture.source) : undefined;
}

function cacheKeyForRenderer(renderer?: WebGLRenderer): object {
  if (!renderer) return rgbaCacheKey;
  let key = rendererCacheKeys.get(renderer);
  if (!key) rendererCacheKeys.set(renderer, (key = {}));
  return key;
}

function textureSources(assets: SceneAssets, key: object) {
  return assets.cache<string, DtsTextureSource>(key, (entry) => {
    // The bitmap cache owns the alternate file, including its decoded image.
    if (!entry.fallback) entry.texture?.dispose();
  });
}

function readyTextureSource(url: string, assets: SceneAssets, key: object) {
  return assets.adoptCached<string, DtsTextureSource>(key, url, (entry) => {
    if (!entry.texture) return false;
    return (
      !entry.fallback ||
      retainBitmapTexture(entry.fallback, assets, entry.texture.source)
    );
  });
}

/** Get a loaded texture, transferring it from the scope being refreshed. */
export function readyDtsKtx2Texture(
  url: string,
  assets: SceneAssets,
): Texture | undefined {
  const key = cacheKeyForRenderer(assets.currentRenderer?.());
  textureSources(assets, key);
  return readyTextureSource(url, assets, key)?.texture;
}

function promoteTextureSource(
  entry: DtsTextureSource | undefined,
  assets: SceneAssets,
  priority: AssetLoadPriority,
): void {
  if (!entry || entry.texture) return;
  if (priority === "critical" || entry.priority === "speculative")
    entry.priority = priority;
  if (entry.fallback) promoteBitmapTexture(entry.fallback, assets, priority);
  else promoteQueuedImage(entry, priority);
}

export function promoteDtsKtx2Texture(
  url: string,
  assets: SceneAssets,
  priority: AssetLoadPriority,
): void {
  const key = cacheKeyForRenderer(assets.currentRenderer?.());
  promoteTextureSource(textureSources(assets, key).get(url), assets, priority);
}

/** Ordinary shape materials can retain the levels authored in the file. */
export function loadDtsKtx2Texture(
  url: string,
  assets: SceneAssets,
  priority: AssetLoadPriority = "demand",
): Promise<Texture> {
  // Preloads can start before a renderer is attached and decode to RGBA.
  // Capture the renderer for both lookup and decode to keep targets separate.
  const renderer = assets.currentRenderer?.();
  const key = cacheKeyForRenderer(renderer);
  const cache = textureSources(assets, key);
  const cached = cache.get(url) ?? readyTextureSource(url, assets, key);
  if (cached) {
    promoteTextureSource(cached, assets, priority);
    return cached.promise;
  }

  const promise = import("./compressedTextures")
    .then(({ decodeKtx2ColorTexture }) =>
      decodeKtx2ColorTexture(url, renderer, assets, entry.priority, entry),
    )
    .catch((error: unknown) => {
      assets.signal.throwIfAborted();
      const fallback = surfaceImageFallback(url);
      if (!fallback) throw error;
      entry.fallback = fallback;
      return loadBitmapTextureAsync(fallback, assets, entry.priority);
    })
    .then((texture) => {
      if (assets.disposed) {
        if (!entry.fallback) texture.dispose();
        assets.signal.throwIfAborted();
      }
      entry.texture = texture;
      sourceUrls.set(texture.source, entry.fallback ?? url);
      return texture;
    })
    .catch((error: unknown) => {
      if (cache.get(url) === entry) cache.delete(url);
      throw error;
    });
  const entry: DtsTextureSource = { priority, promise };
  cache.set(url, entry);
  return promise;
}
