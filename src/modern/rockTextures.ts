import {
  NoColorSpace,
  SRGBColorSpace,
  type WebGLRenderer,
  type Texture,
} from "three";
import { surfaceMapUrl } from "../loaders";
import { createLogger } from "../logger";
import { setupTexture } from "../textureUtils";
import type { GameEngine } from "../engine/gameEngine";
import { loadHtmlTexture } from "../assets/htmlTextures";
import type { SceneAssets } from "../assets/sceneAssets";
import { loadSurfaceTexture } from "../assets/compressedTextures";
import {
  retainGpuResource,
  shareSceneBinding,
} from "../engine/sharedGpuResources";

const log = createLogger("rockTextures");

export function rockSurfaceMaps(
  albedo: string,
): { albedo: string; normal: string; orm: string } | undefined {
  const normal = surfaceMapUrl(albedo, "normal");
  const orm = surfaceMapUrl(albedo, "orm");
  if (normal && orm) return { albedo, normal, orm };
}

export type RockTextures = { albedo: Texture; normal: Texture; orm: Texture };

export type RockMaps = NonNullable<ReturnType<typeof rockSurfaceMaps>>;
type RockListener = (textures: RockTextures | undefined) => void;
async function loadRockTextures(
  renderer: WebGLRenderer,
  maps: RockMaps,
  scene: SceneAssets,
  textures: SceneAssets,
) {
  const anisotropy = renderer.capabilities.getMaxAnisotropy();
  const image = async (url: string, assets: SceneAssets, color: boolean) => {
    const texture = await loadHtmlTexture(url, assets);
    assets.signal.throwIfAborted();
    const space = color ? SRGBColorSpace : NoColorSpace;
    if (
      texture.flipY ||
      texture.anisotropy !== anisotropy ||
      texture.colorSpace !== space
    ) {
      texture.colorSpace = space;
      setupTexture(texture, { noColorSpace: true, anisotropy });
    }
    return texture;
  };
  const data = (kind: "normal" | "orm") =>
    loadSurfaceTexture(maps[kind], renderer, scene, anisotropy, (url) =>
      image(url, scene, false),
    );
  const [albedo, normal, orm] = await Promise.all([
    image(maps.albedo, textures, true),
    data("normal"),
    data("orm"),
  ]);
  return { albedo, normal, orm };
}

/** One host/texture-quality binding per paint. Only the albedo participates in
 * HD texture-scope transfers. The scene owns the fixed PBR data and permits a
 * fresh renderer to select its own supported transcode format. */
export function bindRockTextures(
  engine: GameEngine,
  maps: RockMaps,
  apply: RockListener,
) {
  const scene = engine.sceneAssets;
  return shareSceneBinding<RockTextures>(
    scene,
    bindRockTextures,
    JSON.stringify([maps.albedo, maps.normal, maps.orm]),
    (publish) =>
      engine.prepareTextureWithHost(
        ({ renderer }, _signal, textures) =>
          loadRockTextures(renderer, maps, scene, textures),
        (loaded) => {
          const releaseNormal = retainGpuResource(loaded.normal);
          const releaseOrm = retainGpuResource(loaded.orm);
          publish(loaded);
          return () => {
            publish(undefined);
            releaseNormal();
            releaseOrm();
          };
        },
        (error) =>
          log.warn("Rock textures failed for %s: %o", maps.albedo, error),
        () => [maps.albedo],
      ),
    apply,
  );
}
