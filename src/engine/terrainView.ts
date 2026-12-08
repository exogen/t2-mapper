import type { RenderProfile } from "../assets/renderProfiles";
import {
  Box3,
  Color,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  type MeshStandardMaterial,
  Vector2,
  Vector4,
  Vector3,
  type Material,
} from "three";
import { createLogger } from "../logger";
import {
  gameEntityStore,
  selectSkyData,
  selectSunData,
  type GameEntityState,
} from "../state/gameEntityStore";
import type { TerrainBlockEntity } from "../state/gameEntityTypes";
import { commandCircuitStore } from "../state/commandCircuitStore";
import {
  isModernFeatureEnabled,
  isModernRendering,
  terrainMapViews,
  selectDebugMode,
  selectTerrainMapView,
} from "../graphicsSettings";
import { settingsStore } from "../state/settingsStore";
import type { SceneSun, SceneTerrainBlock } from "../scene/types";
import { torqueToThree } from "../scene/coordinates";
import {
  LIGHTMAP_SIZE,
  TERRAIN_SIZE,
  terrainHeightToWorld,
  type TerrainFile,
} from "../terrain";
import {
  createTerrainDetail,
  type TerrainFixtureLightmapUniforms,
} from "../terrainMaterial";
import { packTerrainMasks, transparentTexture } from "../textureUtils";
import {
  bakeTerrainLightmap,
  prepareTerrainLightmap,
  type TerrainLightmapBake,
} from "../terrainLightmap";
import { createInteriorSunOccluder } from "../terrainInteriorShadow";
import { setShadowCasterBounds } from "../shadowBounds";
import { setTerrainCollisionData } from "../collision/terrainCollision";
import { registerCollisionLoadFailure } from "../collision/collisionContext";
import {
  finishTerrainLightmapBake,
  setTerrainLightmap,
} from "../shapeLighting";
import { cloudShadowUniforms } from "../modern/outdoorAtmosphere";
import { clearFogTerrainRows, setFogTerrainRows } from "../globalFogUniforms";
import {
  DEFAULT_TERRAIN_SQUARE_SIZE,
  terrainCollisionInput,
} from "../world/placement";
import { onTerrainLightmapInvalidated } from "./terrainLightmapControl";
import { invalidateShadows } from "./shadowControl";
import { freezeStaticMatrices, unfreezeStaticMatrices } from "./staticMatrices";
import { createDebugBounds, showWhileDebugTourTarget } from "./debugVisuals";
import { FramePriority } from "./framePriority";
import {
  combineCleanups,
  installWhenReady,
  reaction,
  type Cleanup,
} from "./storeReaction";

import type { FoliageSources, FoliageGround } from "./foliageGround";
import { loadTerrainAsset } from "./terrainCache";
import {
  createTerrainGeometry,
  createVisibilityMask,
  displaceTerrainAndComputeNormals,
} from "./terrainGeometry";
import {
  createBlendedTerrainMaterial,
  createTerrainFallbackMaterial,
  createTerrainDepthMaterial,
  loadTerrainTextures,
  terrainBaseTextureUrls,
  terrainDetailTextureUrls,
  type BlendedTerrainMaterial,
} from "./terrainTileMaterial";
import type { EntityView } from "./entityViews";
import type { GameEngine } from "./gameEngine";
import {
  terrainDetailSurfaceSlice,
  terrainSurfaceSlices,
} from "../modern/terrainSurfaceLayout";

const log = createLogger("TerrainBlock");

const DEFAULT_VISIBLE_DISTANCE = 600;

/**
 * The command circuit overview needs tiles covering the whole map, far
 * beyond the sky's visibleDistance.
 */
const COMMAND_CIRCUIT_VISIBLE_DISTANCE = 3072;

type SunOccluder = (x: number, y: number, z: number) => boolean;

const _tileMatrix = new Matrix4();
const _viewportSize = new Vector2();

/**
 * The Sky's visibleDistance, used to determine how far terrain tiles
 * should render. This matches Tribes 2's terrain tiling behavior.
 */
function selectSkyVisibleDistance(state: GameEntityState): number {
  const visibleDistance = selectSkyData(state)?.visibleDistance ?? 0;
  return visibleDistance > 0 ? visibleDistance : DEFAULT_VISIBLE_DISTANCE;
}

/**
 * Sun direction for lightmap generation (pointing from the sun).
 */
function sunDirectionOf(sun: SceneSun | null): Vector3 {
  if (!sun) return new Vector3(0.57735, -0.57735, 0.57735); // Default diagonal
  const [x, y, z] = torqueToThree(sun.direction);
  const len = Math.sqrt(x * x + y * y + z * z);
  return new Vector3(x / len, y / len, z / len);
}

function sameTerrainBlock(a: SceneTerrainBlock, b: SceneTerrainBlock) {
  const aRuns = a.emptySquareRuns ?? [];
  const bRuns = b.emptySquareRuns ?? [];
  return (
    a.terrFileName === b.terrFileName &&
    a.squareSize === b.squareSize &&
    a.detailTextureName === b.detailTextureName &&
    a.ghostIndex === b.ghostIndex &&
    aRuns.length === bRuns.length &&
    aRuns.every((run, i) => run === bRuns[i])
  );
}

/**
 * The terrain block: the primary tile (with the mission's empty squares)
 * and pooled copies repeated around the camera out to the visible
 * distance, lit by a lightmap that bakes in terrain and building shadows.
 * It also publishes the heightfield for collision and volume fog, the
 * lightmap for shape lighting, and its bounds for the sun's shadow camera.
 * It places itself, so its root is not posed from the entity.
 */
export function createTerrainView(
  entity: TerrainBlockEntity,
  engine: GameEngine,
): EntityView {
  const root = new Group();
  const assets = engine.sceneAssets;
  root.name = entity.id;
  const scene = entity.terrainData;
  const terrainFile = scene.terrFileName;
  const squareSize = scene.squareSize || DEFAULT_TERRAIN_SQUARE_SIZE;
  const settings = settingsStore.getState();
  const terrainMapView: { value: number } = {
    value: terrainMapViews[selectTerrainMapView(settings)].id,
  };
  const terrainParallaxStrength = { value: settings.terrainParallaxStrength };
  const terrainMacroNormalTiling = { value: settings.terrainMacroNormalTiling };
  const terrainMacroNormalStrength = {
    value: settings.terrainMacroNormalStrength,
  };
  const terrainNormalStrength = { value: settings.terrainNormalStrength };
  const terrainDetailStrength = {
    value: settingsStore.getState().terrainDetailStrength,
  };
  const terrainCrackStrength = {
    value: settingsStore.getState().terrainCrackStrength,
  };
  const terrainDetailFalloff = { value: new Vector4() };
  const detailTextureName = scene.detailTextureName || undefined;
  const detail = detailTextureName
    ? createTerrainDetail(squareSize)
    : undefined;
  const blockSize = squareSize * TERRAIN_SIZE;
  // Torque ignores the mission's terrain position and always uses a fixed formula:
  // setPosition(Point3F(-squareSize * (BlockSize >> 1), -squareSize * (BlockSize >> 1), 0));
  // where BlockSize = 256. See tribes2-engine/terrain/terrData.cc:679
  const offset = -squareSize * (TERRAIN_SIZE / 2);
  const basePosition = { x: offset, z: offset };

  // Terrain never moves: the tile mesh and the pooled InstancedMesh keep
  // fixed object transforms (pooled tiles reposition via instance
  // matrices, which are independent of matrixAutoUpdate). This subtree is
  // frozen so three stops recomposing the matrices every frame.
  const staticRoot = new Group();
  root.add(staticRoot);

  // Visibility mask for primary tile (0,0) - may have empty squares
  const primaryVisibilityMask = createVisibilityMask(
    scene.emptySquareRuns ?? [],
  );
  const hasHoles = !!scene.emptySquareRuns?.length;
  // Physical viewport height for the detail texture's fade distance.
  const detailViewportHeight = { value: 0 };

  let disposed = false;
  let terrain: TerrainFile | null = null;
  let stopTerrain: Cleanup;

  // ── Lightmap bake ──

  let sun: SceneSun | null = null;
  let sunDirection = sunDirectionOf(null);
  // Buildings are baked into the lightmap, so the occluder is rebuilt as
  // interiors stream in (invalidations are coalesced in the control
  // module) and a new one re-runs the bake.
  let interiorOccluder: SunOccluder | null = null;
  let lightmapSource: ReturnType<typeof prepareTerrainLightmap> | undefined;
  let bake: TerrainLightmapBake | null = null;
  let bakeDone = false;
  let stopBake: Cleanup;
  /**
   * The tile materials, once their textures have loaded.
   */
  let blendedMaterials: BlendedTerrainMaterial[] = [];

  // The ground is lit immediately; hard shadows arrive over the next frames
  // and their edges are then averaged, all against a per-frame budget so a
  // bake never stalls the load the way one blocking pass would.
  const rebake = () => {
    if (!terrain || isModernRendering(settingsStore.getState())) return;
    stopBake?.();
    lightmapSource ??= prepareTerrainLightmap(
      terrain.heightMap,
      sunDirection,
      squareSize,
    );
    const next = bakeTerrainLightmap(
      lightmapSource,
      { x: basePosition.x, z: basePosition.z },
      interiorOccluder,
    );
    bake = next;
    bakeDone = false;
    const lightmap = next.texture;
    for (const material of blendedMaterials) material.setLightmap(lightmap);
    // Shapes standing on terrain are lit from the lightmap texel under them
    // (the terrain shader's own formula, ambient + NdotL × sun).
    setTerrainLightmap({
      ndotl: lightmap.image.data as Uint8Array,
      size: LIGHTMAP_SIZE,
      squareSize,
      originX: basePosition.z,
      originY: basePosition.x,
      sunColor: sun
        ? new Color(sun.color.r, sun.color.g, sun.color.b)
        : new Color(0.7, 0.7, 0.7),
      ambient: sun
        ? new Color(sun.ambient.r, sun.ambient.g, sun.ambient.b)
        : new Color(0.533, 0.533, 0.533),
    });
    stopBake = () => {
      bake = null;
      setTerrainLightmap(null);
      // A re-bake (interiors finished loading) builds a new texture; the
      // old one's GPU copy has to be released or it leaks for the session.
      lightmap.dispose();
    };
    engine.invalidate();
  };

  const createOccluder = () =>
    createInteriorSunOccluder(
      new Vector3(-sunDirection.x, -sunDirection.y, -sunDirection.z),
    );

  // ── Tile pool ──

  let skyVisibleDistance = selectSkyVisibleDistance(gameEntityStore.getState());
  let commandCircuitActive = commandCircuitStore.getState().active;
  let visibleDistance = skyVisibleDistance;
  let poolSize = 0;
  /**
   * Rebuilds the pooled InstancedMesh at the current pool size.
   */
  let repool: (() => void) | null = null;
  let pooledMesh: InstancedMesh | null = null;
  // Track previous tile bounds to avoid unnecessary instance matrix updates.
  const prevBounds = {
    xStart: Infinity,
    xEnd: -Infinity,
    zStart: Infinity,
    zEnd: -Infinity,
  };
  // Track which mesh instance we last updated — when the pool is rebuilt
  // (poolSize changes), we must force a full update even if the camera
  // bounds haven't changed.
  let lastMesh: InstancedMesh | null = null;

  const updateVisibleDistance = () => {
    visibleDistance = commandCircuitActive
      ? Math.max(skyVisibleDistance, COMMAND_CIRCUIT_VISIBLE_DISTANCE)
      : skyVisibleDistance;
    // The maximum number of tiles that can be visible at once.
    const extent = Math.ceil(visibleDistance / blockSize);
    const gridSize = 2 * extent + 1;
    const size = gridSize * gridSize - 1; // -1 because primary tile is separate
    if (size === poolSize) return;
    poolSize = size;
    repool?.();
  };

  // ── Terrain ──

  function showTerrain(loaded: TerrainFile): () => void {
    // Shared geometry for all tiles - with smooth normals computed from heightmap
    // Uses Torque-style alternating diagonal triangulation for accurate terrain
    const geometry = createTerrainGeometry(blockSize, TERRAIN_SIZE);
    // Displace vertices on CPU and compute smooth normals
    displaceTerrainAndComputeNormals(geometry, loaded.heightMap, squareSize);
    const paintMasks = packTerrainMasks(
      loaded.alphaMaps,
      TERRAIN_SIZE,
      hasHoles ? (primaryVisibilityMask.image.data ?? undefined) : undefined,
    );

    // Register terrain height sampler for item physics simulation, and the
    // raw heightfield for projectile ray collision.
    setTerrainCollisionData(terrainCollisionInput(scene, loaded));
    // Volume-fog height rows span the heightfield's min..max, mirroring
    // the engine's 64-row fog texture (it reads the same range from the
    // terrain's stored height extremes).
    const minHeight = terrainHeightToWorld(loaded.minHeight);
    const maxHeight = terrainHeightToWorld(loaded.maxHeight);
    setFogTerrainRows(minHeight, maxHeight);
    cloudShadowUniforms.cloudShadowTerrainTop.value = maxHeight;
    // The sun's shadow camera is fitted to what casts; the terrain block is
    // the largest caster and sets the frustum on every map.
    setShadowCasterBounds(
      "terrain",
      new Box3(
        new Vector3(basePosition.x, minHeight, basePosition.z),
        new Vector3(
          basePosition.x + blockSize,
          maxHeight,
          basePosition.z + blockSize,
        ),
      ),
    );

    // Each mesh draws a wireframe until the textures load.
    const fallbackMaterial = createTerrainFallbackMaterial();
    const terrainDepth = createTerrainDepthMaterial();
    const holeDepth = scene.emptySquareRuns?.length
      ? createTerrainDepthMaterial(primaryVisibilityMask)
      : undefined;
    let pooledMaterial: Material = fallbackMaterial;
    let castsShadow = false;

    // Primary tile at (0,0) with emptySquares applied. Terrain geometry is
    // centered at origin. Torque's terrain position formula is
    // -squareSize * 128, which equals -blockSize / 2. Since our geometry is
    // already centered, basePosition + geometryOffset cancels to 0.
    const geometryOffset = blockSize / 2;
    const primary = new Mesh(geometry, fallbackMaterial as Material);
    primary.position.set(
      basePosition.x + geometryOffset,
      0,
      basePosition.z + geometryOffset,
    );
    // The unlit wireframe is a loading placeholder, never a shadow caster.
    primary.castShadow = castsShadow;
    staticRoot.add(primary);

    // Pooled tiles — single InstancedMesh, matrices updated each frame.
    // All pooled tiles share the same geometry, material, and visibility
    // mask. Only position differs (set via instance matrices).
    const buildPool = () => {
      const mesh = new InstancedMesh(geometry, pooledMaterial, poolSize);
      mesh.receiveShadow = primary.receiveShadow;
      if (mesh.receiveShadow) mesh.customDepthMaterial = terrainDepth;
      mesh.castShadow = castsShadow;
      mesh.frustumCulled = false;
      staticRoot.add(mesh);
      pooledMesh = mesh;
    };
    const removePool = () => {
      if (!pooledMesh) return;
      staticRoot.remove(pooledMesh);
      pooledMesh.dispose();
      pooledMesh = null;
    };
    buildPool();
    freezeStaticMatrices(staticRoot);
    repool = () => {
      unfreezeStaticMatrices(staticRoot);
      removePool();
      buildPool();
      freezeStaticMatrices(staticRoot);
      engine.invalidate();
    };

    let fixtureLightmap: TerrainFixtureLightmapUniforms | undefined;
    const stopLighting = reaction(
      settingsStore,
      isModernRendering,
      (modern) => {
        if (modern) {
          const uniforms = {
            terrainFixtureMap: { value: transparentTexture },
            terrainFixtureBounds: { value: new Vector4() },
            terrainFixtureGain: { value: 0 },
          };
          fixtureLightmap = uniforms;
          const stop = installWhenReady(
            import("../modern/terrainFixtureLightmap"),
            ({ bindTerrainFixtureLightmap }) =>
              bindTerrainFixtureLightmap(
                engine,
                { minX: basePosition.x, minZ: basePosition.z, size: blockSize },
                uniforms,
              ),
            (error) =>
              log.warn("Could not install terrain fixture lighting: %o", error),
          );
          return () => {
            stop();
            fixtureLightmap = undefined;
          };
        }
        interiorOccluder = createOccluder();
        rebake();
        return () => {
          stopBake?.();
          stopBake = undefined;
          interiorOccluder = null;
          lightmapSource = undefined;
        };
      },
    );

    const baseUrls = () => terrainBaseTextureUrls(loaded.textureNames);
    const detailUrls = () =>
      detailTextureName ? terrainDetailTextureUrls(detailTextureName) : [];
    const stopBaseTextures = engine.prepareTextureWithHost(
      async ({ renderer }, signal, textureAssets) => {
        const urls = baseUrls();
        const textures = await loadTerrainTextures(
          urls,
          renderer,
          signal,
          textureAssets,
        );
        return { textures, urls };
      },
      ({ textures, urls }, { renderer }) =>
        reaction(settingsStore, isModernRendering, (modern) => {
          const debugMode = selectDebugMode(settingsStore.getState());
          const lightmap = modern ? null : bake!.texture;
          const blend = (isPrimary: boolean) =>
            createBlendedTerrainMaterial(textures, {
              hasHoles: isPrimary && hasHoles,
              paintMasks,
              squareSize,
              detailViewportHeight,
              terrainMapView,
              terrainParallaxStrength,
              terrainNormalStrength,
              terrainMacroNormalStrength,
              terrainMacroNormalTiling,
              terrainDetailStrength,
              terrainCrackStrength,
              terrainDetailFalloff,
              detail: detail?.uniforms,
              lightmap,
              fixtureLightmap: isPrimary ? fixtureLightmap : undefined,
              debugMode,
            });
          const primaryBlend = blend(true);
          const pooledBlend = blend(false);
          blendedMaterials = [primaryBlend, pooledBlend];
          const installEnhancements = (
            profiles: (RenderProfile | undefined)[],
            detailProfile: RenderProfile | undefined,
            sky: typeof import("../modern/outdoorSky"),
            maps: typeof import("../modern/terrainSurfaceMaps"),
            {
              createFoliageGround,
              terrainGroundSamplers,
            }: typeof import("./foliageGround"),
          ) => {
            primaryBlend.setReliefShader(maps.reliefShader);
            pooledBlend.setReliefShader(maps.reliefShader);
            const stockSlices = terrainSurfaceSlices(profiles);
            const groundSources: FoliageSources = {
              normalStrength: terrainNormalStrength,
              textures,
              stockSlices,
              grassHeights: profiles.map((p) => p?.grassHeight),
              renderer,
              normals: geometry.attributes.normal,
              detail: detail?.uniforms,
              surfaces: null,
            };
            let sampler: FoliageGround | undefined;
            const ground = () =>
              (sampler ??= createFoliageGround(
                loaded,
                squareSize,
                true,
                groundSources,
              ));
            terrainGroundSamplers.set(engine, ground);
            const stopGrass = reaction(
              settingsStore,
              (s) => isModernFeatureEnabled(s, "terrainGrass"),
              (enabled) => {
                if (!enabled) return;
                const assets = engine.sceneAssets;
                return installWhenReady(
                  import("../modern/terrainGrass"),
                  ({ installTerrainGrass }) => {
                    if (assets.disposed) return;
                    return installTerrainGrass(
                      engine,
                      root,
                      loaded,
                      squareSize,
                      true,
                      groundSources,
                      ground(),
                    );
                  },
                  (error) => {
                    if (!assets.disposed)
                      log.warn("Unable to install terrain grass: %o", error);
                  },
                );
              },
            );
            const stopSurfaces = maps.bindTerrainSurfaceMaps(
              engine,
              urls,
              stockSlices,
              paintMasks,
              stockSlices.some((slice) => slice >= 0) ||
                terrainDetailSurfaceSlice(detailProfile) >= 0,
              true,
              (maps) => {
                groundSources.surfaces = maps?.stock ? maps : null;
                primaryBlend.setSurfaceMaps(maps);
                pooledBlend.setSurfaceMaps(maps);
                engine.invalidate();
              },
            );
            const stopMacro = reaction(
              settingsStore,
              (s) => s.terrainMacroNormalStrength > 0,
              (enabled) =>
                enabled
                  ? maps.bindTerrainMacroNormal(engine, (map) => {
                      primaryBlend.setMacroNormalMap(map);
                      pooledBlend.setMacroNormalMap(map);
                      engine.invalidate();
                    })
                  : undefined,
            );
            const releaseSky = sky.bindTerrainSky(
              engine,
              blendedMaterials.map(
                ({ material }) => material as MeshStandardMaterial,
              ),
            );
            return combineCleanups(
              stopGrass,
              stopSurfaces,
              stopMacro,
              releaseSky,
              () => {
                if (terrainGroundSamplers.get(engine) === ground)
                  terrainGroundSamplers.delete(engine);
              },
            );
          };
          const assets = engine.sceneAssets;
          const stopEnhancements = modern
            ? installWhenReady(
                Promise.all([
                  import("../modern/outdoorSky"),
                  import("../modern/terrainSurfaceMaps"),
                  import("./foliageGround"),
                  import("../assets/renderProfiles").then(
                    ({ loadRenderProfile }) =>
                      Promise.all(
                        [...urls, ...detailUrls()].map((url) =>
                          loadRenderProfile(url, assets),
                        ),
                      ),
                  ),
                ]),
                ([sky, maps, ground, profiles]) =>
                  installEnhancements(
                    profiles.slice(0, urls.length),
                    profiles[urls.length],
                    sky,
                    maps,
                    ground,
                  ),
                (error) =>
                  log.warn("Could not install terrain enhancements: %o", error),
              )
            : undefined;
          primary.material = primaryBlend.material;
          primary.receiveShadow = modern;
          const stopContact = modern
            ? installWhenReady(
                import("./terrainContactCapture"),
                ({ createTerrainContactCapture, terrainContactCaptures }) => {
                  const appearance = {
                    capture: createTerrainContactCapture(
                      primary,
                      minHeight,
                      maxHeight,
                      { size: blockSize, material: pooledBlend.material },
                    ),
                    revision: () => {
                      const settings = settingsStore.getState();
                      return [
                        primaryBlend.material.version,
                        pooledBlend.material.version,
                        detail?.uniforms.detailTexture.value?.id,
                        fixtureLightmap?.terrainFixtureMap.value.id,
                        fixtureLightmap?.terrainFixtureGain.value,
                        settings.sunStrength,
                        settings.skyStrength,
                        settings.cloudShadowStrength,
                        settings.shadowsEnabled,
                        settings.terrainMacroNormalStrength,
                        settings.terrainMacroNormalTiling,
                        settings.terrainNormalStrength,
                        settings.terrainDetailStrength,
                        settings.terrainCrackStrength,
                        sun?.direction,
                        sun?.color.r,
                        sun?.color.g,
                        sun?.color.b,
                        sun?.ambient.r,
                        sun?.ambient.g,
                        sun?.ambient.b,
                      ].join(",");
                    },
                  };
                  terrainContactCaptures.set(engine, appearance);
                  engine.invalidate();
                  return () => {
                    if (terrainContactCaptures.get(engine) === appearance)
                      terrainContactCaptures.delete(engine);
                  };
                },
                (error) =>
                  log.warn(
                    "Could not install terrain contact capture: %o",
                    error,
                  ),
              )
            : undefined;
          primary.customDepthMaterial = modern
            ? (holeDepth ?? terrainDepth)
            : undefined;
          pooledMaterial = pooledBlend.material;
          castsShadow = primary.castShadow = true;
          if (pooledMesh) {
            pooledMesh.material = pooledMaterial;
            pooledMesh.receiveShadow = modern;
            pooledMesh.customDepthMaterial = modern ? terrainDepth : undefined;
            pooledMesh.castShadow = true;
          }
          // Shadow maps are frozen: the newly ready solid terrain now casts.
          invalidateShadows();
          engine.invalidate();
          return () => {
            stopEnhancements?.();
            stopContact?.();
            primary.receiveShadow = false;
            primary.customDepthMaterial = undefined;
            for (const { material } of blendedMaterials) material.dispose();
            blendedMaterials = [];
            primary.material = fallbackMaterial;
            pooledMaterial = fallbackMaterial;
            castsShadow = primary.castShadow = false;
            if (pooledMesh) {
              pooledMesh.material = fallbackMaterial;
              pooledMesh.receiveShadow = false;
              pooledMesh.customDepthMaterial = undefined;
              pooledMesh.castShadow = false;
            }
            invalidateShadows();
          };
        }),
      (error: unknown) =>
        log.error("Failed to load textures for %s: %o", terrainFile, error),
      baseUrls,
    );
    // A detail-only change leaves the blended layers and shadow casters
    // installed. The shared uniforms disable the detail pass until it loads.
    let stopDetailTexture: Cleanup;
    if (detail && detailTextureName) {
      stopDetailTexture = engine.prepareTextureWithHost(
        async ({ renderer }, signal, textureAssets) => {
          const urls = detailUrls();
          const [texture] = await loadTerrainTextures(
            urls,
            renderer,
            signal,
            textureAssets,
          );
          return { texture, url: urls[0] };
        },
        ({ texture, url }) => {
          if (!texture) return;
          return reaction(settingsStore, isModernRendering, (modern) => {
            detail.setTexture(texture);
            engine.invalidate();
            const profile =
              modern &&
              url &&
              import("../assets/renderProfiles").then(({ loadRenderProfile }) =>
                loadRenderProfile(url, engine.sceneAssets),
              );
            const stop = profile
              ? installWhenReady(
                  profile,
                  (value) => {
                    detail.setTexture(
                      texture,
                      terrainDetailSurfaceSlice(value),
                    );
                    engine.invalidate();
                  },
                  (error) =>
                    log.warn("Could not install terrain detail: %o", error),
                )
              : undefined;
            return () => {
              stop?.();
              detail.setTexture(null);
            };
          });
        },
        (error: unknown) =>
          log.warn(
            "Failed to load terrain detail %s: %o",
            detailTextureName,
            error,
          ),
        detailUrls,
      );
    }

    engine.invalidate();

    return combineCleanups(
      () => {
        setTerrainCollisionData(null);
        clearFogTerrainRows();
        cloudShadowUniforms.cloudShadowTerrainTop.value = 0;
        setShadowCasterBounds("terrain", null);
        repool = null;
        unfreezeStaticMatrices(staticRoot);
        removePool();
        staticRoot.remove(primary);
        if (castsShadow) invalidateShadows();
        holeDepth?.dispose();
        terrainDepth.dispose();
        fallbackMaterial.dispose();
        for (const { material } of blendedMaterials) material.dispose();
        blendedMaterials = [];
        geometry.dispose();
        paintMasks.dispose();
      },
      showWhileDebugTourTarget(staticRoot, entity.id, () => {
        let maxH = 0;
        for (let i = 0; i < loaded.heightMap.length; i++) {
          const h = terrainHeightToWorld(loaded.heightMap[i]);
          if (h > maxH) maxH = h;
        }
        const lines = createDebugBounds([blockSize, maxH, blockSize]);
        lines.position.set(
          basePosition.x + blockSize / 2,
          maxH / 2,
          basePosition.z + blockSize / 2,
        );
        return lines;
      }),
      stopLighting,
      reaction(
        settingsStore,
        (state) => state.terrainDetailFalloff,
        ({ stockReach, stockStart, reliefReach, reliefStart }) => {
          terrainDetailFalloff.value.set(
            stockReach,
            stockStart,
            reliefReach,
            reliefStart,
          );
          engine.invalidate();
        },
      ),
      reaction(
        settingsStore,
        (state) => state.terrainDetailStrength,
        (value) => {
          terrainDetailStrength.value = value;
          engine.invalidate();
        },
      ),
      reaction(
        settingsStore,
        (state) => state.terrainCrackStrength,
        (value) => {
          terrainCrackStrength.value = value;
          engine.invalidate();
        },
      ),
      reaction(settingsStore, selectTerrainMapView, (view) => {
        terrainMapView.value = terrainMapViews[view].id;
        engine.invalidate();
      }),
      reaction(
        settingsStore,
        (s) => s.terrainParallaxStrength,
        (value) => {
          terrainParallaxStrength.value = value;
          engine.invalidate();
        },
      ),
      reaction(
        settingsStore,
        (s) => s.terrainNormalStrength,
        (value) => {
          terrainNormalStrength.value = value;
          engine.invalidate();
        },
      ),
      reaction(
        settingsStore,
        (s) => s.terrainMacroNormalStrength,
        (value) => {
          terrainMacroNormalStrength.value = value;
          engine.invalidate();
        },
      ),
      reaction(
        settingsStore,
        (s) => s.terrainMacroNormalTiling,
        (value) => {
          terrainMacroNormalTiling.value = value;
          engine.invalidate();
        },
      ),
      stopBaseTextures,
      stopDetailTexture,
    );
  }

  void loadTerrainAsset(terrainFile, assets).then(
    (loaded) => {
      if (disposed) return;
      log.debug("Terrain ready: %s", terrainFile);
      terrain = loaded;
      stopTerrain = showTerrain(loaded);
    },
    (error: unknown) => {
      if (disposed) return;
      log.debug(
        "Terrain failed: %s error=%s",
        terrainFile,
        (error as Error).message,
      );
      stopTerrain = registerCollisionLoadFailure(scene.ghostIndex);
    },
  );

  const stopSystems = combineCleanups(
    reaction(gameEntityStore, selectSunData, (data) => {
      sun = data;
      const direction = sunDirectionOf(data);
      if (!direction.equals(sunDirection)) lightmapSource = undefined;
      sunDirection = direction;
      if (terrain && !isModernRendering(settingsStore.getState())) {
        interiorOccluder = createOccluder();
        rebake();
      }
    }),
    onTerrainLightmapInvalidated(() => {
      if (!terrain || isModernRendering(settingsStore.getState())) return;
      const next = createOccluder();
      // Rebuilding to the same "nothing can cast" leaves the bake alone.
      if (next === interiorOccluder) return;
      interiorOccluder = next;
      rebake();
    }),
    reaction(gameEntityStore, selectSkyVisibleDistance, (distance) => {
      skyVisibleDistance = distance;
      updateVisibleDistance();
    }),
    reaction(
      commandCircuitStore,
      (state) => state.active,
      (active) => {
        commandCircuitActive = active;
        updateVisibleDistance();
      },
    ),
    reaction(settingsStore, selectDebugMode, (debugMode) => {
      if (blendedMaterials.length === 0) return;
      for (const material of blendedMaterials) material.setDebugMode(debugMode);
      engine.invalidate();
    }),
    engine.scheduler.add(FramePriority.PostCamera, () => {
      if (!bake || bakeDone) return;
      bakeDone = bake.step(8);
      if (bakeDone) finishTerrainLightmapBake();
      engine.invalidate();
    }),
    engine.scheduler.add(FramePriority.PostCamera, ({ camera }) => {
      const mesh = pooledMesh;
      if (!mesh) return;
      const relativeCamX = camera.position.x - basePosition.x;
      const relativeCamZ = camera.position.z - basePosition.z;
      const xStart = Math.floor((relativeCamX - visibleDistance) / blockSize);
      const xEnd = Math.ceil((relativeCamX + visibleDistance) / blockSize);
      const zStart = Math.floor((relativeCamZ - visibleDistance) / blockSize);
      const zEnd = Math.ceil((relativeCamZ + visibleDistance) / blockSize);
      // Early exit if bounds haven't changed AND we're still on the same mesh.
      if (
        mesh === lastMesh &&
        xStart === prevBounds.xStart &&
        xEnd === prevBounds.xEnd &&
        zStart === prevBounds.zStart &&
        zEnd === prevBounds.zEnd
      ) {
        return;
      }
      lastMesh = mesh;
      prevBounds.xStart = xStart;
      prevBounds.xEnd = xEnd;
      prevBounds.zStart = zStart;
      prevBounds.zEnd = zEnd;
      const geometryOffset = blockSize / 2;
      let count = 0;
      for (let x = xStart; x < xEnd; x++) {
        for (let z = zStart; z < zEnd; z++) {
          if (x === 0 && z === 0) continue;
          _tileMatrix.makeTranslation(
            basePosition.x + x * blockSize + geometryOffset,
            0,
            basePosition.z + z * blockSize + geometryOffset,
          );
          mesh.setMatrixAt(count, _tileMatrix);
          count++;
        }
      }
      mesh.count = count;
      mesh.instanceMatrix.needsUpdate = true;
      // Pooled tiles are shadow casters; their repositioning invalidates the
      // frozen shadow map (rare — only when the camera crosses a block).
      if (mesh.castShadow) invalidateShadows();
    }),
    engine.scheduler.add(FramePriority.PostCamera, ({ renderer }) => {
      // dglProjectRadius uses the physical viewport: CSS height × DPR.
      detailViewportHeight.value =
        renderer.getSize(_viewportSize).y * renderer.getPixelRatio();
    }),
  );

  return {
    root,
    update(next) {
      // Same block: an identity rebuild in the store changes nothing here.
      return (
        next.renderType === "TerrainBlock" &&
        sameTerrainBlock(scene, next.terrainData)
      );
    },
    dispose() {
      disposed = true;
      stopSystems();
      stopTerrain?.();
      stopTerrain = undefined;
      stopBake?.();
      stopBake = undefined;
      bake = null;
      terrain = null;
      primaryVisibilityMask.dispose();
    },
  };
}
