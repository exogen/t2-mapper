import {
  DefaultLoadingManager,
  LoadingManager,
  NoColorSpace,
  RepeatWrapping,
  RGBAFormat,
  RGBA_ASTC_4x4_Format,
  RGBA_BPTC_Format,
  UnsignedByteType,
  type CompressedTexture,
  type WebGLRenderer,
} from "three";
import type { KTX2Loader } from "three/addons/loaders/KTX2Loader.js";
import basisWrapperUrl from "three/addons/libs/basis/basis_transcoder.js?url";
import basisWasmUrl from "three/addons/libs/basis/basis_transcoder.wasm?url";
import type { AssetLoadPriority } from "./assetLoadQueue";
import {
  ktx2TextureCache,
  ktx2TextureKey,
  loadQueuedImage,
  promoteQueuedImage,
  type Ktx2Use,
  type QueuedKtx2Texture,
} from "./imageLoading";
import type { SceneAssets } from "./sceneAssets";

import { surfaceImageFallback } from "../loaders";
import { createLogger } from "../logger";
import { isKtx2TextureUrl } from "../textureUtils";
import type { Texture } from "three";

const log = createLogger("CompressedTextures");
// Request RGBA pixels from Basis for CPU-built terrain arrays or a KTX2-only
// companion on a GPU without a suitable compressed transcode target.
const rgbaTarget = {
  extensions: { has: () => false },
} as unknown as WebGLRenderer;

type Decoder = {
  loader: Promise<KTX2Loader>;
  tasks: Set<Promise<unknown>>;
};

function canDecodeKtx2() {
  return typeof WebAssembly !== "undefined" && typeof Worker !== "undefined";
}

function supportsCompressedSurfaceTextures(renderer: WebGLRenderer) {
  return (
    canDecodeKtx2() &&
    (renderer.extensions?.has("WEBGL_compressed_texture_astc") ||
      renderer.extensions?.has("EXT_texture_compression_bptc"))
  );
}

async function createDecoder(renderer: WebGLRenderer) {
  const { KTX2Loader } = await import("three/addons/loaders/KTX2Loader.js");
  const path = "/basis/";
  const manager = new LoadingManager().setURLModifier((url) =>
    DefaultLoadingManager.resolveURL(
      url === path + "basis_transcoder.js"
        ? basisWrapperUrl
        : url === path + "basis_transcoder.wasm"
          ? basisWasmUrl
          : url,
    ),
  );
  const loader = new KTX2Loader(manager)
    .setTranscoderPath(path)
    .detectSupport(renderer);
  try {
    await loader.init();
    return loader;
  } catch (error) {
    loader.dispose();
    throw error;
  }
}

function sceneDecoder(renderer: WebGLRenderer, assets: SceneAssets) {
  const cache = assets.world.cache<WebGLRenderer, Decoder>(
    createDecoder,
    (decoder) => {
      // Terminating Three's worker pool drops unresolved jobs. Let current jobs
      // finish so their scene-abort checks can release the results.
      void Promise.allSettled(decoder.tasks).then(() =>
        decoder.loader.then(
          (loader) => loader.dispose(),
          () => {},
        ),
      );
    },
  );
  let decoder = cache.get(renderer);
  if (!decoder) {
    const loader = createDecoder(renderer);
    decoder = { loader, tasks: new Set() };
    cache.set(renderer, decoder);
    void loader.catch(() => cache.delete(renderer));
  }
  return decoder;
}

/** Keep the worker pool alive until a glTF using KHR_texture_basisu finishes. */
export function gltfTextureDecoder(
  assets: SceneAssets,
  parsing: Promise<unknown>,
) {
  const decoder = sceneDecoder(
    assets.currentRenderer?.() ?? rgbaTarget,
    assets,
  );
  decoder.tasks.add(parsing);
  const release = () => decoder.tasks.delete(parsing);
  void parsing.then(release, release);
  return decoder.loader;
}

async function decodeTexture(
  bytes: ArrayBuffer,
  renderer: WebGLRenderer,
  assets: SceneAssets,
) {
  const decoder = sceneDecoder(renderer, assets);
  const task = decoder.loader.then((loader) => {
    assets.signal.throwIfAborted();
    return new Promise<CompressedTexture>((resolve, reject) =>
      loader.parse(bytes, resolve, reject),
    );
  });
  decoder.tasks.add(task);
  try {
    return await task;
  } finally {
    decoder.tasks.delete(task);
  }
}

function validSurfaceTexture(texture: CompressedTexture, rgba: boolean) {
  const { width, height } = texture.image;
  const levels = 1 + Math.floor(Math.log2(Math.max(width, height)));
  // Keep the original packed data quality. Three may offer other transcode
  // targets, but these maps use the lossless image fallback on those GPUs.
  return (
    ((rgba && Number(texture.format) === RGBAFormat) ||
      texture.format === RGBA_ASTC_4x4_Format ||
      texture.format === RGBA_BPTC_Format) &&
    !texture.premultiplyAlpha &&
    texture.mipmaps.length === levels &&
    texture.mipmaps.every(
      (mip, i) =>
        mip.width === Math.max(1, Math.floor(width / 2 ** i)) &&
        mip.height === Math.max(1, Math.floor(height / 2 ** i)),
    )
  );
}

export async function loadCompressedSurfaceTexture(
  url: string,
  renderer: WebGLRenderer,
  assets: SceneAssets,
  anisotropy: number,
) {
  if (renderer !== rgbaTarget && !supportsCompressedSurfaceTextures(renderer))
    return;
  return loadKtx2(url, renderer, assets, anisotropy, "surface");
}

async function fetchKtx2(
  url: string,
  renderer: WebGLRenderer,
  assets: SceneAssets,
  anisotropy: number,
  use: Ktx2Use,
) {
  const { signal } = assets;
  const response = await fetch(DefaultLoadingManager.resolveURL(url), {
    signal,
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const bytes = await response.arrayBuffer();
  signal.throwIfAborted();
  // S3TC requires block-aligned base dimensions. Keep the original dimensions
  // of ordinary raster twins on any GPU by decoding odd sizes to RGBA.
  const header = new DataView(bytes);
  const unaligned =
    use === "color" &&
    header.byteLength >= 28 &&
    (header.getUint32(20, true) % 4 !== 0 ||
      header.getUint32(24, true) % 4 !== 0);
  const texture = await decodeTexture(
    bytes,
    unaligned ? rgbaTarget : renderer,
    assets,
  );
  if (
    signal.aborted ||
    (use === "surface" &&
      !validSurfaceTexture(texture, renderer === rgbaTarget)) ||
    "isCompressedArrayTexture" in texture ||
    "isCompressedCubeTexture" in texture ||
    "isData3DTexture" in texture
  ) {
    texture.dispose();
    signal.throwIfAborted();
    throw new Error("Unexpected KTX2 texture format or mip chain");
  }
  if (use === "surface") texture.colorSpace = NoColorSpace;
  texture.wrapS = texture.wrapT = RepeatWrapping;
  texture.anisotropy = anisotropy;
  texture.name = url;
  texture.needsUpdate = true;
  return texture;
}

/** Decode a standalone color texture whose caller owns the result. */
export async function decodeKtx2ColorTexture(
  url: string,
  renderer: WebGLRenderer | undefined,
  assets: SceneAssets,
  priority: AssetLoadPriority,
  queueKey: object,
) {
  if (!canDecodeKtx2()) throw new Error(`KTX2 decoding unavailable for ${url}`);
  return loadQueuedImage(
    url,
    () =>
      fetchKtx2(
        url,
        renderer ?? rgbaTarget,
        assets,
        renderer?.capabilities.getMaxAnisotropy() ?? 1,
        "color",
      ),
    { signal: assets.signal, priority, key: queueKey },
  );
}

function loadKtx2(
  url: string,
  renderer: WebGLRenderer,
  assets: SceneAssets,
  anisotropy: number,
  use: Ktx2Use,
  priority: AssetLoadPriority = "demand",
  queueKey = {},
) {
  const cache = ktx2TextureCache(renderer, assets);
  const key = ktx2TextureKey(url, use, anisotropy);
  const cached = cache.get(key);
  if (cached) {
    promoteQueuedImage(cached.queueKey, priority);
    return cached.promise;
  }
  const pending = loadQueuedImage(
    url,
    () => fetchKtx2(url, renderer, assets, anisotropy, use),
    {
      signal: assets.signal,
      priority,
      key: queueKey,
      onLoad: (texture) => {
        entry.ready = texture;
      },
      onError: () => cache.delete(key),
    },
  );
  const entry: QueuedKtx2Texture = {
    promise: pending,
    queueKey,
    use,
  };
  cache.set(key, entry);
  if (use === "pixels") {
    // The canvas or bitmap owns its own copy after decode.
    void pending.then(
      (texture) => {
        cache.delete(key);
        texture.dispose();
      },
      () => {},
    );
  }
  return pending;
}

/** Standard color textures can use any transcode target supported by Three. */
export async function loadKtx2ColorTexture(
  url: string,
  renderer: WebGLRenderer | undefined,
  assets: SceneAssets,
  priority: AssetLoadPriority,
  loadImage: (url: string) => Promise<Texture>,
): Promise<Texture> {
  const fallback = surfaceImageFallback(url);
  try {
    if (canDecodeKtx2()) {
      return await loadKtx2(
        url,
        renderer ?? rgbaTarget,
        assets,
        renderer?.capabilities.getMaxAnisotropy() ?? 1,
        "color",
        priority,
      );
    }
  } catch (error) {
    assets.signal.throwIfAborted();
    if (!fallback) throw error;
    log.warn("Using image fallback for %s: %o", url, error);
  }
  if (fallback) return loadImage(fallback);
  throw new Error(`KTX2 decoding unavailable for ${url}`);
}

export async function loadKtx2Pixels(
  url: string,
  assets: SceneAssets,
  priority?: AssetLoadPriority,
  queueKey?: object,
): Promise<{ data: Uint8Array; width: number; height: number }> {
  if (!canDecodeKtx2()) throw new Error(`KTX2 decoding unavailable for ${url}`);
  const texture = await loadKtx2(
    url,
    rgbaTarget,
    assets,
    1,
    "pixels",
    priority,
    queueKey,
  );
  const mip = texture.mipmaps[0];
  if (
    Number(texture.format) !== RGBAFormat ||
    texture.type !== UnsignedByteType ||
    !mip ||
    !(mip.data instanceof Uint8Array) ||
    mip.data.length !== mip.width * mip.height * 4
  ) {
    throw new Error(`Missing RGBA pixels for ${url}`);
  }
  if (!texture.premultiplyAlpha)
    return { data: mip.data, width: mip.width, height: mip.height };
  const data = mip.data.slice();
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3];
    if (alpha === 0 || alpha === 255) continue;
    for (let channel = i; channel < i + 3; channel++)
      data[channel] = Math.min(255, Math.round((data[channel] * 255) / alpha));
  }
  return { data, width: mip.width, height: mip.height };
}

export async function loadKtx2Canvas(
  url: string,
  assets: SceneAssets,
  priority?: AssetLoadPriority,
  queueKey?: object,
) {
  const { data, width, height } = await loadKtx2Pixels(
    url,
    assets,
    priority,
    queueKey,
  );
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Could not prepare KTX2 pixels");
  const image = context.createImageData(width, height);
  image.data.set(data);
  context.putImageData(image, 0, 0);
  return canvas;
}

export async function loadSurfaceTexture(
  url: string,
  renderer: WebGLRenderer | undefined,
  assets: SceneAssets,
  anisotropy: number,
  loadImage: (url: string) => Promise<Texture>,
): Promise<Texture> {
  if (!isKtx2TextureUrl(url)) return loadImage(url);
  const fallback = surfaceImageFallback(url);
  try {
    const target =
      renderer && supportsCompressedSurfaceTextures(renderer)
        ? renderer
        : !fallback
          ? rgbaTarget
          : undefined;
    if (target) {
      const texture = await loadCompressedSurfaceTexture(
        url,
        target,
        assets,
        anisotropy,
      );
      if (texture) return texture;
    }
  } catch (error) {
    assets.signal.throwIfAborted();
    if (!fallback) throw error;
    log.warn("Using image fallback for %s: %o", url, error);
  }
  if (!fallback) throw new Error(`Missing image fallback for ${url}`);
  return loadImage(fallback);
}
