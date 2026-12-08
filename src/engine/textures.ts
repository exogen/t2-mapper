import { type Texture, type WebGLRenderer } from "three";
import {
  loadAssetTexture,
  loadHtmlTexture,
  recordSkippedHtmlTextureUpload,
} from "../assets/htmlTextures";
import { sharedSceneAssets, type SceneAssets } from "../assets/sceneAssets";
import { isKtx2TextureUrl } from "../textureUtils";

/**
 * Load several textures, then prepare them and upload them to the GPU
 * ahead of their first draw.
 */
export async function loadTextures(
  urls: readonly string[],
  renderer: WebGLRenderer,
  setup?: (texture: Texture) => void,
  signal?: AbortSignal,
  assets?: SceneAssets,
  ktx2: "color" | "raster" | "surface" = "color",
): Promise<Texture[]> {
  const textures = await Promise.all(
    urls.map((url) => {
      if (ktx2 === "raster" || !isKtx2TextureUrl(url))
        return loadHtmlTexture(url, assets);
      if (ktx2 === "surface") return loadPackedTexture(url, renderer, assets);
      return loadAssetTexture(url, assets, "demand", renderer);
    }),
  );
  for (const texture of textures) {
    if (signal?.aborted) {
      recordSkippedHtmlTextureUpload();
      continue;
    }
    setup?.(texture);
    if (signal?.aborted) {
      recordSkippedHtmlTextureUpload();
      continue;
    }
    renderer.initTexture(texture);
  }
  return textures;
}

/** Packed maps keep the high-quality transcode targets and linear channels. */
function loadPackedTexture(
  url: string,
  renderer: WebGLRenderer,
  assets: SceneAssets = sharedSceneAssets,
): Promise<Texture> {
  return import("../assets/compressedTextures").then(({ loadSurfaceTexture }) =>
    loadSurfaceTexture(
      url,
      renderer,
      assets,
      renderer.capabilities.getMaxAnisotropy(),
      (image) => loadHtmlTexture(image, assets),
    ),
  );
}
