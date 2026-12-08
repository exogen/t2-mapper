import type { Texture, WebGLRenderer } from "three";
import type { SceneAssets } from "../assets/sceneAssets";
import { optionalTextureUrl } from "../loaders";
import { createLogger } from "../logger";
import { setupTexture } from "../textureUtils";
import { loadTextures } from "../engine/textures";

const log = createLogger("SwampSurfaceMaps");
const layers = [
  ["swamp-film", "uSwampFilm", "WATER_SWAMP"],
  ["swamp-normal", "uSwampNormal", "WATER_SWAMP_RELIEF"],
  ["swamp-floating-leaves", "uFloatingLeaves", "WATER_FLOATING_LEAVES"],
  ["swamp-floating-slopes", "uFloatingSlopes", "WATER_FLOATING_RELIEF"],
  ["shore-debris", "uShoreDebris", "WATER_SHORE_DEBRIS"],
  ["shore-foam", "uShoreFoam", "WATER_SHORE_FOAM"],
] as const;

/** Install the artwork together so each pool compiles the finished shader once. */
export async function loadSwampSurfaceMaps(
  renderer: WebGLRenderer,
  signal: AbortSignal,
  assets: SceneAssets,
) {
  const anisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy());
  return Promise.all(
    layers.map(async ([name, uniform, define]) => {
      let texture: Texture | undefined;
      const url =
        optionalTextureUrl(`textures/liquidtiles/${name}.ktx2`, true) ??
        optionalTextureUrl(`textures/liquidtiles/${name}.webp`);
      if (url) {
        try {
          [texture] = await loadTextures(
            [url],
            renderer,
            (tex) => setupTexture(tex, { noColorSpace: true, anisotropy }),
            signal,
            assets,
            "surface",
          );
        } catch (error) {
          signal.throwIfAborted();
          log.warn("Swamp surface map %s unavailable: %o", name, error);
        }
      }
      return { uniform, define, texture };
    }),
  );
}
