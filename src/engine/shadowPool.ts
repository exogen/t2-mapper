import type { Mesh } from "three";
import { shadowCasters } from "./shadowCasters";
import { collectShadowMeshes, ShadowPoolRuntime } from "./shadowPoolRuntime";
import { FramePriority } from "./framePriority";
import { combineCleanups } from "./storeReaction";
import type { GameEngine } from "./gameEngine";

/**
 * Queue projected shadows after the scene's final matrix update. Draw their
 * atlases at the start of the next frame, while that complete pose is intact.
 */
export function installShadowPool(engine: GameEngine): () => void {
  const runtime = new ShadowPoolRuntime();
  return combineCleanups(
    () => runtime.dispose(),
    engine.withHost(({ scene, renderer }) => {
      const restore = () => runtime.invalidateAtlases();
      restore();
      renderer.domElement.addEventListener("webglcontextrestored", restore);
      scene.add(runtime.decals);
      return () => {
        renderer.domElement.removeEventListener(
          "webglcontextrestored",
          restore,
        );
        scene.remove(runtime.decals);
      };
    }),
    engine.onSceneAssetsRelease(() => runtime.clearCasters()),
    engine.scheduler.add(FramePriority.ShadowAtlas, ({ renderer }) =>
      runtime.renderPending(renderer),
    ),
    engine.onBeforeRender((renderer, scene, camera) =>
      runtime.update(renderer, scene, camera),
    ),
  );
}

/** Use the actor's posed meshes in the same shadow pass as the landscape.
 * Revisit the hierarchy as mounts and native detail levels stream in. */
export function installSunShadowCasters(
  engine: GameEngine,
  includeSun = true,
): () => void {
  const enabled = new Set<Mesh>();
  const visible = new Set<Mesh>();
  const meshes: Mesh[] = [];
  const stop = engine.onBeforeRender(() => {
    visible.clear();
    // Cached lightning maps sample the previous stroke's depth without
    // submitting the stock leaf cutouts to the sun cascades on every frame.
    const lightning = engine.lightningEffects.needsShadowCasters;
    const casting = includeSun || lightning;
    if (!casting && !enabled.size) return;
    for (const caster of casting ? shadowCasters() : []) {
      if (!(caster.castsSunShadow ?? caster.enabled) || caster.alpha <= 0)
        continue;
      meshes.length = 0;
      collectShadowMeshes(caster.root, meshes, lightning);
      for (const mesh of meshes) {
        visible.add(mesh);
        if (!mesh.castShadow) {
          mesh.castShadow = true;
          enabled.add(mesh);
        }
      }
    }
    for (const mesh of enabled) {
      if (visible.has(mesh)) continue;
      mesh.castShadow = false;
      enabled.delete(mesh);
    }
  });
  return () => {
    stop();
    for (const mesh of enabled) mesh.castShadow = false;
  };
}
