import { Box3, Group, MeshBasicMaterial, Vector3, type Texture } from "three";
import { createLogger } from "../logger";
import type { DIFMaterial, DIFModel } from "../dif/difLoader";
import { DIFLighting } from "../dif/difLighting";
import type { DIFCollisionMesh } from "../dif/difCollision";
import { interiorLightingTime } from "../scene/interiorAlarm";
import type { SceneInteriorInstance } from "../scene/types";
import { invalidateInteriorLighting } from "../shapeLighting";
import { engineStore } from "../state/engineStore";
import { streamClock } from "../state/streamPlaybackStore";
import {
  DEFAULT_FACE_SMOOTHING_ANGLE,
  isModernFeatureEnabled,
  isModernRendering,
  selectDebugMode,
  selectOriginalDIFLightmap,
} from "../graphicsSettings";
import { settingsStore } from "../state/settingsStore";
import type { InteriorInstanceEntity } from "../state/gameEntityTypes";
import { loadHtmlTexture, retainAssetTexture } from "../assets/htmlTextures";
import { loadInterior } from "../assets/interiorAssets";
import type { InteriorPaint } from "../resourcePaths";
import {
  interiorPaintForUrl,
  interiorToUrl,
  renderProfileUrl,
  textureToUrl,
} from "../loaders";
import { interiorPlacement } from "../world/placement";
import { interiorColliderMeshes } from "../world/colliderPolicy";
import { setupTexture } from "../textureUtils";
import { setShadowCasterBounds } from "../shadowBounds";
import {
  registerInteriorCollider,
  unregisterInteriorCollider,
} from "../collision/worldCollision";
import { registerCollisionLoadFailure } from "../collision/collisionContext";
import { injectCustomFog } from "../fogShader";
import { globalFogUniforms } from "../globalFogUniforms";
import { injectBakedLightning } from "./weatherShaders";
import { injectSurfaceWeather, trackWeatherMaterial } from "./weatherShaders";
import {
  injectInteriorLighting,
  rockEdgeWidthUniform,
} from "../interiorMaterial";
import { createInteriorSurface } from "./interiorSurface";
import type { RenderProfile } from "../assets/renderProfiles";
import { invalidateShadows } from "./shadowControl";
import { invalidateTerrainLightmap } from "./terrainLightmapControl";
import { freezeStaticMatrices, unfreezeStaticMatrices } from "./staticMatrices";
import { createDebugBounds, showWhileDebugTourTarget } from "./debugVisuals";
import { loadTextures } from "./textures";
import {
  combineCleanups,
  installWhenReady,
  reaction,
  type Cleanup,
} from "./storeReaction";
import { WorldLabel } from "./worldLabel";
import {
  createPlaceholder,
  disposeMesh,
  showDebugPlaceholder,
} from "./placeholders";
import type { EntityView } from "./entityViews";
import type { GameEngine } from "./gameEngine";

const log = createLogger("InteriorInstance");

type InteriorSurfaces = typeof import("../modern/interiorPhysicalSurfaces");
let interiorSurfaces: InteriorSurfaces | undefined;

function samePlacement(
  a: SceneInteriorInstance,
  b: SceneInteriorInstance,
): boolean {
  return (
    a.interiorFile === b.interiorFile &&
    a.ghostIndex === b.ghostIndex &&
    JSON.stringify([a.transform, a.scale]) ===
      JSON.stringify([b.transform, b.scale])
  );
}

/**
 * An interior: its DIF surfaces with per-instance (alarm-aware) lighting,
 * collision for the camera and projectiles, a contribution to the sun's
 * shadow frustum, and its building shadow baked into the terrain.
 */
export function createInteriorView(
  entity: InteriorInstanceEntity,
  engine: GameEngine,
): EntityView {
  const root = new Group();
  const assets = engine.sceneAssets;
  root.name = entity.id;
  let lightingState = entity.interiorData;
  const { interiorFile, ghostIndex } = lightingState;
  const label = `${ghostIndex}: ${interiorFile}`;
  const modelUrl = interiorToUrl(interiorFile);

  // The placement never moves after the ghost's transform is applied.
  const placement = new Group();
  const { position, quaternion, scale } = interiorPlacement({
    transform: lightingState.transform,
    scale: lightingState.scale,
  });
  placement.position.fromArray(position);
  placement.quaternion.copy(quaternion);
  placement.scale.fromArray(scale);
  root.add(placement);
  freezeStaticMatrices(placement);

  const loading = createPlaceholder("orange");
  placement.add(loading);

  let disposed = false;
  let stopModel: Cleanup;

  void loadInterior(modelUrl, assets).then(
    (interior) => {
      if (disposed) return;
      disposeMesh(loading);
      stopModel = showInteriorModel(interior);
      engine.invalidate();
    },
    (error: unknown) => {
      if (disposed) return;
      log.error(
        "Failed to load %s: %s",
        interiorFile,
        (error as Error).message,
      );
      disposeMesh(loading);
      stopModel = combineCleanups(
        registerCollisionLoadFailure(ghostIndex),
        showDebugPlaceholder(placement, "red", label),
      );
    },
  );

  let applyLighting: () => void = () => {};

  function showInteriorModel(interior: DIFModel): () => void {
    let roundingRockEdges = false;
    const lighting = new DIFLighting(interior);
    const model = new Group();
    placement.add(model);
    let colliderMeshes: DIFCollisionMesh[] = [];
    const fixtures = new Set<string>();
    let updateTerrainEmitters: (() => void) | undefined;

    const prepare = (material: DIFMaterial) => {
      const time = engineStore.getState().playback.recording
        ? streamClock.worldTime
        : performance.now() / 1000;
      const lightTime = interiorLightingTime(
        lightingState,
        time,
        lighting.model.interior.hasAlarmState,
      );
      lighting.prepare(material, lightTime * 1000);
    };

    const meshes = interior.surfaceMeshes.map((node, i) => {
      const material = trackWeatherMaterial(lighting.materials[i]);
      // A cached static material can outlive the texture scope while no
      // instance is mounted. Its released source has no image to draw.
      if (material.map && !material.map.image) {
        material.map = null;
        material.needsUpdate = true;
      }
      const outsideVisible = material.outsideVisible;
      const receivesRain = () =>
        outsideVisible && !fixtures.has(material.resourcePath);
      const rockEdgeSlots = (): number =>
        roundingRockEdges ? (node.geometry.userData.rockEdgeSlots ?? -1) : -1;
      material.defines = {
        ...material.defines,
        DEBUG_MODE: selectDebugMode(settingsStore.getState()) ? 1 : 0,
      };
      material.onBeforeCompile = (shader) => {
        injectCustomFog(shader, globalFogUniforms);
        injectInteriorLighting(shader, {
          surfaceOutsideVisible: outsideVisible,
          dynamicLights: true,
        });
        if (outsideVisible) injectBakedLightning(shader, "diffuseColor.rgb");
        if (receivesRain()) injectSurfaceWeather(shader, "masonry", false);
      };
      material.customProgramCacheKey = () =>
        `dif:${outsideVisible}${receivesRain() ? ":wet" : ""}`;
      material.needsUpdate = true;
      const surface = createInteriorSurface(node, material, rockEdgeSlots);
      model.add(surface.mesh);
      return surface;
    });
    // One unlit material per original atlas. The Texture already selects UV1
    // and carries the embedded PNG's sRGB encoding.
    let originalMaps: Map<Texture | null, MeshBasicMaterial> | undefined;
    // Animated lightmaps (alarm lights, flicker) refresh before each draw.
    const updatePrepare = () => {
      for (const { node, material, mesh, syncMaps } of meshes) {
        if (originalMaps) {
          const atlas = lighting.baseLightMap(material);
          let unlit = originalMaps.get(atlas);
          if (!unlit) {
            unlit = new MeshBasicMaterial({
              map: atlas,
              color: atlas ? 0xffffff : 0x000000,
              fog: false,
              toneMapped: false,
            });
            originalMaps.set(atlas, unlit);
          }
          mesh.material = unlit;
          mesh.onBeforeRender = node.onBeforeRender;
          continue;
        }
        syncMaps();
        mesh.onBeforeRender = lighting.hasAnimatedLightMap(
          material,
          lightingState.alarmState ?? false,
        )
          ? () => {
              prepare(material);
              syncMaps();
            }
          : node.onBeforeRender;
      }
    };
    applyLighting = () => {
      if (lighting.setAlarmState(lightingState.alarmState ?? false)) {
        for (const mesh of colliderMeshes)
          mesh.alarmState = lighting.alarmState;
        invalidateInteriorLighting();
        updateTerrainEmitters?.();
      }
      updatePrepare();
      engine.invalidate();
    };
    applyLighting();
    invalidateShadows();

    // Surfaces already have lighting while the shared base textures stream in.
    const textureGroups = new Map<string, typeof meshes>();
    for (const surface of meshes) {
      const path = surface.material.resourcePath;
      const group = textureGroups.get(path) ?? [];
      group.push(surface);
      textureGroups.set(path, group);
    }
    const stopTextures = combineCleanups(
      ...[...textureGroups].map(([path, surfaces]) =>
        engine.prepareTextureWithHost(
          async ({ renderer }, signal, textureAssets) => {
            const url = textureToUrl(path);
            const [texture] = await loadTextures(
              [url],
              renderer,
              (texture: Texture) =>
                setupTexture(texture, {
                  anisotropy: renderer.capabilities.getMaxAnisotropy(),
                }),
              signal,
              textureAssets,
            );
            return { texture, url };
          },
          ({ texture, url }) => {
            for (const { material, syncMaps } of surfaces) {
              material.map = texture;
              material.needsUpdate = true;
              syncMaps();
            }
            // The shadow map is frozen, and alpha-tested surfaces cast
            // through their texture: re-render it with this one.
            invalidateShadows();
            engine.invalidate();
            return () => {
              // Static DIF instances share cached materials and CPU textures.
              // A quality change can leave this binding on its original cache
              // when the source is unchanged. Only clear replaced maps.
              const retiringTextures = url !== textureToUrl(path);
              for (const { material, syncMaps } of surfaces) {
                if (retiringTextures && material.map === texture) {
                  material.map = null;
                  material.needsUpdate = true;
                }
                syncMaps();
              }
              if (retiringTextures) invalidateShadows();
            };
          },
          (error: unknown) =>
            log.warn("texture failed for %s: %o", interiorFile, error),
          () => [textureToUrl(path)],
          retainAssetTexture,
        ),
      ),
    );

    // Register this interior's native BSP/hulls for collision. Interiors
    // are static, so world matrices are snapshotted once. Which meshes
    // qualify is `interiorColliderMeshes` — shared with the headless
    // world builder so both see identical geometry. Keyed on the GHOST
    // index, not `entity.id` (a per-session counter that differs between
    // stacks), so a dump of this world is comparable with a headless
    // build's. Mission mode has no ghosts, hence the fallback.
    const collisionId =
      ghostIndex != null ? `ghost:${ghostIndex}` : `mission:${entity.id}`;
    colliderMeshes = interiorColliderMeshes(
      model,
      interior,
    ) as DIFCollisionMesh[];
    for (const mesh of colliderMeshes) {
      mesh.alarmState = lighting.alarmState;
    }
    registerInteriorCollider(collisionId, colliderMeshes);
    // This building's shadow on the ground is baked into the terrain
    // lightmap, and that bake reads the interior colliders.
    invalidateTerrainLightmap();
    // Interiors cast into the sun's shadow map, and a tower can stand
    // above the terrain's own bounds, so the frustum has to include them.
    const worldBounds = new Box3().setFromObject(model);
    setShadowCasterBounds(collisionId, worldBounds);
    // Static geometry: stop three from recomposing every mesh's matrix on
    // every frame. Interiors are the biggest static subtrees in the scene.
    freezeStaticMatrices(model);

    function bindRockEdges() {
      return combineCleanups(
        () => {
          roundingRockEdges = false;
          for (const surface of meshes) surface.syncSmoothing();
        },
        reaction(
          settingsStore,
          (s) =>
            isModernFeatureEnabled(s, "rockEdgeBlending")
              ? s.rockEdgeAngle
              : null,
          (angle) => {
            const wasEnabled = roundingRockEdges;
            roundingRockEdges = angle !== null;
            const apply = () => {
              if (angle !== null) interior.setRockEdgeAngle(angle);
              for (const surface of meshes) surface.syncSmoothing();
              engine.invalidate();
            };
            if (wasEnabled && roundingRockEdges) {
              const timer = setTimeout(apply, 120);
              return () => clearTimeout(timer);
            }
            apply();
          },
        ),
        reaction(
          settingsStore,
          (s) => s.rockEdgeWidthCm,
          (cm) => {
            rockEdgeWidthUniform.value = cm / 100;
            engine.invalidate();
          },
        ),
      );
    }

    function bindFixtureEmitters() {
      if (!fixtures.size) return;
      return reaction(settingsStore, isModernRendering, (modern) => {
        if (!modern) return;
        const exteriorPaths = Array.from(textureGroups)
          .filter(([, surfaces]) =>
            surfaces.some(({ material }) => material.outsideVisible),
          )
          .map(([path]) => path);
        if (!exteriorPaths.some((path) => fixtures.has(path))) return;
        return installWhenReady(
          import("../modern/terrainFixtureLightmap"),
          ({ bindInteriorTerrainEmitters }) => {
            const albedos = new Map<string, Texture>();
            const emitters = bindInteriorTerrainEmitters(
              engine,
              model,
              lighting,
              fixtures,
              () => albedos,
            );
            updateTerrainEmitters = emitters.update;
            // Direct emission and bounce read exterior albedos on the CPU.
            // Keep the readable copies separate from the draw textures.
            const stopAlbedos = assets.bindTextures((textures) => {
              if (albedos.size) {
                albedos.clear();
                emitters.update();
              }
              return combineCleanups(
                ...exteriorPaths.map((path) => {
                  const url = textureToUrl(path);
                  return installWhenReady(
                    loadHtmlTexture(url, textures),
                    (texture) => {
                      albedos.set(path, texture);
                      emitters.update();
                    },
                    (error) =>
                      log.warn("Fixture albedo %s failed: %o", url, error),
                  );
                }),
              );
            });
            return () => {
              stopAlbedos();
              updateTerrainEmitters = undefined;
              emitters.dispose();
            };
          },
          (error) =>
            log.warn(
              "Could not install fixture lighting for %s: %o",
              interiorFile,
              error,
            ),
        );
      });
    }

    function bindShading(paints: ReadonlyMap<string, InteriorPaint>) {
      return reaction(settingsStore, selectOriginalDIFLightmap, (original) => {
        if (original) {
          const maps = new Map<Texture | null, MeshBasicMaterial>();
          originalMaps = maps;
          updatePrepare();
          engine.invalidate();
          return () => {
            originalMaps = undefined;
            for (const { mesh, material } of meshes) mesh.material = material;
            for (const unlit of maps.values()) unlit.dispose();
            updatePrepare();
            engine.invalidate();
          };
        }
        return reaction(settingsStore, isModernRendering, (modern) => {
          if (!modern || assets.disposed) return;
          const install = (
            {
              installPhysicalSurfaces,
              installInteriorTerrainContact,
            }: InteriorSurfaces,
            profile?: RenderProfile,
          ) => {
            interior.setSmoothingAngle(DEFAULT_FACE_SMOOTHING_ANGLE);
            for (const surface of meshes) surface.syncSmoothing();
            const blended = profile?.interiorRock === "blended";
            if (blended) interior.enableRockNormals();
            return combineCleanups(
              profile?.interiorRock ? bindRockEdges() : undefined,
              installPhysicalSurfaces(
                engine,
                textureGroups,
                profile,
                blended ? { bounds: worldBounds } : undefined,
                paints,
              ),
              installInteriorTerrainContact(
                engine,
                meshes,
                worldBounds,
                fixtures,
              ),
            );
          };
          const hasProfile = renderProfileUrl(modelUrl);
          if (!hasProfile && interiorSurfaces) return install(interiorSurfaces);
          return installWhenReady(
            Promise.all([
              interiorSurfaces ??
                import("../modern/interiorPhysicalSurfaces").then(
                  (module) => (interiorSurfaces = module),
                ),
              hasProfile
                ? import("../assets/renderProfiles").then(
                    ({ loadRenderProfile }) =>
                      assets.disposed
                        ? undefined
                        : loadRenderProfile(modelUrl, assets),
                  )
                : undefined,
            ]),
            ([surfaces, profile]) =>
              assets.disposed ? undefined : install(surfaces, profile),
            (error) =>
              log.warn(
                "Physical surfaces failed for %s: %o",
                interiorFile,
                error,
              ),
          );
        });
      });
    }

    // Use the fixture and rock roles of the currently selected paint.
    function bindPaintProfiles() {
      const paths = [...textureGroups.keys()];
      let paints: Map<string, InteriorPaint>;
      const selected = (path: string) =>
        interiorPaintForUrl(textureToUrl(path));
      return assets.bindTextures(
        () => {
          paints = new Map();
          for (const path of paths) {
            const paint = selected(path);
            if (paint) paints.set(path, paint);
          }
          fixtures.clear();
          for (const [path, paint] of paints)
            if (paint.exteriorFixture) fixtures.add(path);
          for (const { material } of meshes) material.needsUpdate = true;
          return combineCleanups(bindFixtureEmitters(), bindShading(paints));
        },
        () => paths.every((path) => paints.get(path) === selected(path)),
      );
    }

    return combineCleanups(
      () => {
        unfreezeStaticMatrices(model);
        unregisterInteriorCollider(collisionId);
        colliderMeshes = [];
        invalidateTerrainLightmap();
        setShadowCasterBounds(collisionId, null);
        placement.remove(model);
        lighting.dispose();
        invalidateShadows();
      },
      bindPaintProfiles(),
      // Debug mode: the shader's debug define, and a label.
      reaction(settingsStore, selectDebugMode, (debugMode) => {
        for (const { material } of meshes) {
          material.defines = {
            ...material.defines,
            DEBUG_MODE: debugMode ? 1 : 0,
          };
          material.needsUpdate = true;
        }
        for (const surface of meshes) surface.setPhysicalDebug(debugMode);
        if (!debugMode) return;
        const debugLabel = new WorldLabel(model, label);
        return () => debugLabel.dispose();
      }),
      showWhileDebugTourTarget(model, entity.id, () => {
        const box = new Box3().setFromObject(interior.scene);
        const lines = createDebugBounds(
          box.getSize(new Vector3()).toArray() as [number, number, number],
        );
        lines.position.copy(box.getCenter(new Vector3()));
        return lines;
      }),
      stopTextures,
    );
  }

  return {
    root,
    update(next) {
      if (
        next.renderType !== "InteriorInstance" ||
        !samePlacement(lightingState, next.interiorData)
      )
        return false;
      // An alarm or power change: relight in place.
      lightingState = next.interiorData;
      applyLighting();
      return true;
    },
    dispose() {
      disposed = true;
      stopModel?.();
      if (loading.parent) disposeMesh(loading);
      unfreezeStaticMatrices(placement);
    },
  };
}
