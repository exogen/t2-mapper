import {
  Box3,
  BoxGeometry,
  type Camera,
  DoubleSide,
  Frustum,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  NoColorSpace,
  PlaneGeometry,
  type Scene,
  Vector2,
  Vector3,
  type ShaderMaterial,
  type Texture,
} from "three";
import { createLogger } from "../logger";
import {
  optionalTextureUrl,
  surfaceMapUrl,
  textureCompanionUrl,
  textureToUrl,
} from "../loaders";
import {
  getWaterTime,
  isWaterType,
  LIQUID_TYPES,
  setWaterBody,
  setWaterTime,
  WATER_REPEAT,
  WATER_WAVE_SCALE,
  type WaterInfo,
} from "../collision/waterLevel";
import { waterInfoFor } from "../world/placement";
import { torqueToThree, type SceneWaterBlock } from "../scene";
import { setupTexture } from "../textureUtils";
import { classicWaterShaders, createWaterMaterial } from "../waterMaterial";
import { globalFogUniforms } from "../globalFogUniforms";
import { engineStore } from "../state/engineStore";
import { streamClock } from "../state/streamPlaybackStore";
import { isModernRendering, selectDebugMode } from "../graphicsSettings";
import { settingsStore } from "../state/settingsStore";
import type { WaterBlockEntity } from "../state/gameEntityTypes";
import { createDebugBounds, showWhileDebugTourTarget } from "./debugVisuals";
import type { EntityView } from "./entityViews";
import { FramePriority } from "./framePriority";
import { loadTextures } from "./textures";
import { combineCleanups, installWhenReady, reaction } from "./storeReaction";
import type { GameEngine } from "./gameEngine";
import { createSkyFogBandCache } from "../skyFogBands";
import type { FogState } from "./fogState";
import { observeOutdoorSky } from "./skyState";

const log = createLogger("WaterBlock");
type Vec3Tuple = [number, number, number];

/**
 * Terrain coordinate offset from world space.
 * In Tribes 2, terrain coordinates are offset by +1024 from world coordinates.
 * This allows world positions like (-672, -736) to map to valid terrain
 * positions (352, 288) after the offset.
 */
const TERRAIN_OFFSET = WATER_REPEAT / 2;

const _repMatrix = new Matrix4();
const _frustum = new Frustum();
const _viewProjection = new Matrix4();
const _eye = new Vector3();

/**
 * Calculate tessellation to match Tribes 2 engine.
 *
 * The engine uses two modes based on water size:
 * - High-res mode (size <= 1024): 32-unit blocks with 5x5 vertices = 8 units between verts
 * - Normal mode (size > 1024): 64-unit blocks with 5x5 vertices = 16 units between verts
 *
 * Each block has 4 segments (5 vertices across), creating 32 triangles per block.
 */
function calculateWaterSegments(
  sizeX: number,
  sizeZ: number,
): [number, number] {
  // High-res mode threshold: 1024 world units (128 terrain squares × 8 units)
  const isHighRes = sizeX <= 1024 && sizeZ <= 1024;

  // Vertex spacing: 8 units for high-res, 16 units for normal
  const vertexSpacing = isHighRes ? 8 : 16;

  // Calculate segments (vertices - 1)
  const segmentsX = Math.max(4, Math.ceil(sizeX / vertexSpacing));
  const segmentsZ = Math.max(4, Math.ceil(sizeZ / vertexSpacing));

  return [segmentsX, segmentsZ];
}

/**
 * Terrain rep index for a camera coordinate (terrain space / 2048).
 * Matches fluidQuadTree.cc RunQuadTree():
 *   I = (s32)(m_Eye.X / 2048.0f);
 *   if( m_Eye.X < 0.0f )  I--;
 * (truncation toward zero, then decrement for negative).
 */
function cameraRepIndex(coord: number): number {
  const terrain = coord + TERRAIN_OFFSET;
  let i = Math.trunc(terrain / WATER_REPEAT);
  if (terrain < 0) i--;
  return i;
}

/**
 * Subdivided plane for the water surface, tessellated to match Tribes 2
 * (5x5 vertices per block) so vertex displacement can create visible waves.
 */
function createSurfaceGeometry(scaleX: number, scaleZ: number) {
  const [segmentsX, segmentsZ] = calculateWaterSegments(scaleX, scaleZ);
  // PlaneGeometry is created in the XY plane; rotate it to lie flat in XZ.
  const geometry = new PlaneGeometry(scaleX, scaleZ, segmentsX, segmentsZ);
  geometry.rotateX(-Math.PI / 2);
  // The instance sits at the collision surface and its snapped min corner.
  geometry.translate(scaleX / 2, 0, scaleZ / 2);
  return geometry;
}

function setupWaterTexture(texture: Texture, anisotropy: number) {
  texture.colorSpace = NoColorSpace;
  setupTexture(texture, { anisotropy, noColorSpace: true });
}

function bindWaterShading(
  engine: GameEngine,
  mesh: Mesh,
  material: ShaderMaterial,
  surfaceUrl: string,
  body: WaterInfo,
  modernSurface: WaterBlockEntity["modernSurface"],
  riverDistance: () => number,
) {
  if (!isWaterType(body.liquidType)) return;
  // Source images are shared by all visible pools and retired with the
  // scene asset cache. A missing detail map still leaves usable water.
  const bindMap = (
    url: string | undefined,
    uniform: string,
    define: string,
  ) => {
    if (!url) return;
    return engine.prepareTextureWithHost(
      ({ renderer }, signal, assets) =>
        loadTextures(
          [url],
          renderer,
          (tex) =>
            setupWaterTexture(
              tex,
              Math.min(4, renderer.capabilities.getMaxAnisotropy()),
            ),
          signal,
          assets,
          "surface",
        ),
      ([map]) => {
        material.uniforms[uniform].value = map;
        material.defines[define] = 1;
        material.needsUpdate = true;
        engine.invalidate();
        return () => {
          material.uniforms[uniform].value = null;
          delete material.defines[define];
          material.needsUpdate = true;
          engine.invalidate();
        };
      },
      (error) => log.warn("water surface map %s failed: %o", url, error),
      () => [url],
    );
  };
  const bindNormal = (generic = false) =>
    bindMap(
      surfaceMapUrl(surfaceUrl, "normal"),
      "uSurfaceNormal",
      generic ? "WATER_SURFACE_NORMAL" : "WATER_ALGAE_NORMAL",
    );
  return reaction(
    settingsStore,
    (s) =>
      !isModernRendering(s)
        ? "classic"
        : s.modernWater
          ? "modern"
          : "classicWithMaps",
    (mode) => {
      if (mode === "classic") return;
      if (mode === "classicWithMaps")
        return material.uniforms.uEnvMapIntensity.value
          ? bindNormal()
          : undefined;
      return engine.prepareWithHost(
        async (_, signal) => {
          const [optics, profile] = await Promise.all([
            import("../modern/waterShaders"),
            import("../assets/renderProfiles").then(({ loadRenderProfile }) =>
              loadRenderProfile(surfaceUrl, engine.sceneAssets),
            ),
          ]);
          signal.throwIfAborted();
          const preset = profile?.waterBank;
          const bank =
            modernSurface === "algaeMats" || preset === "swamp"
              ? "swamp"
              : preset === "riverSand" &&
                  body.liquidType === LIQUID_TYPES.riverwater
                ? "sand"
                : preset === "wash"
                  ? "wash"
                  : undefined;
          const river =
            bank &&
            (await Promise.all([
              import("../modern/riverWater"),
              import("../modern/riverBankWash"),
            ]));
          return { optics, bank, river } as const;
        },
        ({ optics, bank, river }) => {
          const algaeMats = bank === "swamp",
            blueRiver = bank === "sand",
            greenRiver = bank === "wash";
          Object.assign(material, optics.modernWaterShaders);
          Object.assign(material.uniforms, optics.modernWaterUniforms);
          mesh.receiveShadow = material.lights = true;
          material.defines.MODERN_WATER = 1;
          material.needsUpdate = true;
          let reflectionFog: FogState | undefined;
          let cancelPaint: (() => void) | undefined;
          const fallbackCurve = material.uniforms.skyPaintCurve;
          const fallbackSun = material.uniforms.allowSkySun;
          const surfaceBands = createSkyFogBandCache();
          const previousDraw = material.onBeforeRender;
          material.onBeforeRender = function (...args) {
            previousDraw.apply(this, args);
            if (
              !reflectionFog ||
              !material.uniforms.horizonStrength.value ||
              !material.uniforms.fogEnabled.value
            )
              return;
            const bands = surfaceBands(
              reflectionFog.visibleDistance,
              reflectionFog.fogVolumes,
              body.surfaceZ,
            );
            material.uniforms.fogBands.value.set(
              bands.h0,
              bands.h1,
              bands.alpha0,
              bands.alpha1,
            );
            material.uniforms.skyRadius.value = bands.radius;
          };
          const stopSky = observeOutdoorSky(engine, (sky, radiance) => {
            cancelPaint?.();
            reflectionFog = radiance?.fog;
            const cube = sky && "isCubeTexture" in sky ? sky : null;
            material.uniforms.uSkyCube = radiance?.map ?? { value: cube };
            material.uniforms.skyWorldSpace = radiance?.worldSpace ?? {
              value: false,
            };
            material.uniforms.skyPaintCurve = radiance?.curve ?? fallbackCurve;
            material.uniforms.allowSkySun = radiance?.allowSun ?? fallbackSun;
            cancelPaint =
              !radiance && cube
                ? installWhenReady(
                    import("../modern/skyPaintAnalysis"),
                    ({ skyPaintProfile }) => {
                      const paint = skyPaintProfile(cube);
                      fallbackCurve.value.copy(paint.curve);
                      fallbackSun.value = paint.allowSun;
                      engine.invalidate();
                      return () => {
                        fallbackCurve.value.set(0.18, 0, 0, 0);
                        fallbackSun.value = false;
                      };
                    },
                    (error) => log.warn("Sky paint unavailable: %o", error),
                  )
                : undefined;
            if (sky && "isColor" in sky)
              material.uniforms.uSkyTint.value.copy(sky);
            material.uniforms.uSkyKind.value = cube ? 2 : sky ? 1 : 0;
            engine.invalidate();
          });
          if (blueRiver) material.defines.WATER_BLUE_RIVER = 1;
          material.uniforms.uRiverLevel.value = body.surfaceZ;
          // Compute the shallow surface's light contribution before framebuffer
          // blending, while both the shading and its coverage have float precision.
          material.premultipliedAlpha = (greenRiver || blueRiver) && !algaeMats;
          const stopRiver = river?.[0].bindRiverWater(
            engine,
            mesh,
            material,
            () => riverDistance() < optics.RIVER_REFLECTION_DISTANCE,
          );
          let stopWash: (() => void) | undefined;
          if (river && bank && mesh.parent) {
            const [nx, nz] = calculateWaterSegments(body.sizeY, body.sizeX);
            stopWash = river[1].bindRiverBankWash(
              engine,
              mesh.parent,
              material,
              body,
              new Vector2(body.sizeY / nx, body.sizeX / nz),
              bank,
            );
          }
          const current = blueRiver
            ? textureCompanionUrl(surfaceUrl, ".current.webp")
            : undefined;
          const stopCurrent = current
            ? bindMap(current, "uBlueCurrent", "WATER_BLUE_CURRENT")
            : undefined;
          const stopRipples =
            blueRiver || material.uniforms.uRippleSlope.value > 0
              ? bindMap(
                  optionalTextureUrl("textures/liquidtiles/ripples.webp"),
                  "uRippleNormal",
                  "WATER_RIPPLE_MAP",
                )
              : undefined;
          const stopDebris =
            greenRiver && !algaeMats
              ? bindMap(
                  optionalTextureUrl("textures/liquidtiles/shore-debris.webp"),
                  "uShoreDebris",
                  "WATER_SHORE_DEBRIS",
                )
              : undefined;
          const stopFoam =
            greenRiver && !algaeMats
              ? bindMap(
                  optionalTextureUrl("textures/liquidtiles/shore-foam.webp"),
                  "uShoreFoam",
                  "WATER_SHORE_FOAM",
                )
              : undefined;
          const stopMats = algaeMats
            ? engine.prepareWithHost(
                async ({ renderer }, signal) => {
                  const assets = engine.sceneAssets;
                  const { loadSwampSurfaceMaps } =
                    await import("../modern/swampSurfaceMaps");
                  signal.throwIfAborted();
                  return loadSwampSurfaceMaps(renderer, signal, assets);
                },
                (layers) => {
                  for (const { uniform, define, texture } of layers) {
                    if (!texture) continue;
                    material.uniforms[uniform].value = texture;
                    material.defines[define] = 1;
                  }
                  const stopAlgae = !material.defines.WATER_SWAMP
                    ? bindNormal()
                    : undefined;
                  material.needsUpdate = true;
                  engine.invalidate();
                  return () => {
                    stopAlgae?.();
                    for (const { uniform, define } of layers) {
                      material.uniforms[uniform].value = null;
                      delete material.defines[define];
                    }
                    material.needsUpdate = true;
                    engine.invalidate();
                  };
                },
              )
            : undefined;
          const stopMaps = combineCleanups(
            stopCurrent,
            stopRipples,
            stopDebris,
            stopFoam,
            stopMats,
            !algaeMats && !current ? bindNormal(true) : undefined,
          );
          return () => {
            stopMaps();
            stopWash?.();
            stopRiver?.();
            stopSky();
            cancelPaint?.();
            material.onBeforeRender = previousDraw;
            material.uniforms.uSkyCube = { value: null };
            material.uniforms.skyWorldSpace = { value: false };
            material.uniforms.skyPaintCurve = fallbackCurve;
            material.uniforms.allowSkySun = fallbackSun;
            mesh.receiveShadow = material.lights = false;
            material.premultipliedAlpha = false;
            delete material.defines.MODERN_WATER;
            delete material.defines.WATER_BLUE_RIVER;
            Object.assign(material, classicWaterShaders);
            for (const key of Object.keys(optics.modernWaterUniforms))
              delete material.uniforms[key];
            material.needsUpdate = true;
            engine.invalidate();
          };
        },
        (error: unknown) => log.warn("Modern water unavailable: %o", error),
      );
    },
  );
}

/** One wave clock for every pool, including pools that stream in mid-demo. */
export function installWaterClock(engine: GameEngine) {
  let seconds = 0;
  return combineCleanups(
    () => setWaterTime(0),
    engine.scheduler.add(FramePriority.WaterSurface, ({ delta }) => {
      if (!settingsStore.getState().animationEnabled) seconds = 0;
      else if (engineStore.getState().playback.recording)
        seconds = streamClock.worldTime;
      else seconds += delta;
      setWaterTime(seconds);
    }),
  );
}

/**
 * Whether two states of a block draw the same surface (its water body
 * may still differ).
 */
function sameSurface(a: SceneWaterBlock, b: SceneWaterBlock): boolean {
  if (a === b) return true;
  return (
    a.surfaceName === b.surfaceName &&
    a.envMapName === b.envMapName &&
    a.surfaceOpacity === b.surfaceOpacity &&
    a.waveMagnitude === b.waveMagnitude &&
    a.liquidType === b.liquidType &&
    a.envMapIntensity === b.envMapIntensity &&
    JSON.stringify([a.transform, a.scale]) ===
      JSON.stringify([b.transform, b.scale])
  );
}

function bindWaterSurface(
  group: Group,
  entity: WaterBlockEntity,
  body: WaterInfo,
  engine: GameEngine,
) {
  const scene = entity.waterData;
  // Some missions use invisible liquid volumes. Even a fully transparent
  // surface would write depth and hide effects drawn later.
  if (scene.surfaceOpacity === 0) return;
  const surfaceGeometry = createSurfaceGeometry(body.sizeY, body.sizeX);

  const fallbackMaterial = new MeshBasicMaterial({
    color: "#00fbff",
    transparent: true,
    opacity: 0.4,
    wireframe: true,
    side: DoubleSide,
  });
  const waveHeight = 2 * WATER_WAVE_SCALE * Math.abs(body.waveMagnitude);
  surfaceGeometry.computeBoundingBox();
  const localBounds = surfaceGeometry.boundingBox!.clone();
  localBounds.min.y -= waveHeight;
  localBounds.max.y += waveHeight;
  const tiles = Array.from({ length: 9 }, () => {
    const fallback = new Mesh(surfaceGeometry, fallbackMaterial);
    group.add(fallback);
    return { fallback, bounds: new Box3() };
  });
  let water: { mesh: InstancedMesh; material: ShaderMaterial } | null = null;
  let repX = NaN,
    repZ = NaN;
  let uploadedMask = -1;
  let riverDistance = Infinity;
  const lastProjection = new Matrix4();
  let lastRange = NaN;
  const updateTiles = (camera: Camera, fog: Scene["fog"]) => {
    camera.updateWorldMatrix(true, false);
    _eye.setFromMatrixPosition(camera.matrixWorld);
    const x = cameraRepIndex(_eye.x),
      z = cameraRepIndex(_eye.z);
    const moved = x !== repX || z !== repZ;
    if (moved) {
      repX = x;
      repZ = z;
      tiles.forEach(({ bounds, fallback }, i) => {
        fallback.position.set(
          body.minY + (x + (i % 3) - 1) * WATER_REPEAT - TERRAIN_OFFSET,
          body.surfaceZ,
          body.minX +
            (z + Math.floor(i / 3) - 1) * WATER_REPEAT -
            TERRAIN_OFFSET,
        );
        bounds.copy(localBounds).translate(fallback.position);
      });
    }
    if (!water) return;
    const range =
      fog && "far" in fog && globalFogUniforms.fogEnabled.value
        ? fog.far * globalFogUniforms.fogDistanceScale.value
        : Infinity;
    _viewProjection.multiplyMatrices(
      camera.projectionMatrix,
      camera.matrixWorldInverse,
    );
    if (
      !moved &&
      uploadedMask !== -1 &&
      range === lastRange &&
      lastProjection.equals(_viewProjection)
    )
      return;
    lastProjection.copy(_viewProjection);
    lastRange = range;
    _frustum.setFromProjectionMatrix(
      _viewProjection,
      camera.coordinateSystem,
      camera.reversedDepth,
    );
    let mask = 0,
      nearest = Infinity;
    for (let i = 0; i < tiles.length; ++i) {
      const { bounds } = tiles[i];
      if (!_frustum.intersectsBox(bounds)) continue;
      const distance = bounds.distanceToPoint(_eye);
      if (distance > range) continue;
      mask |= 1 << i;
      nearest = Math.min(nearest, distance);
    }
    riverDistance = _eye.y >= body.surfaceZ - waveHeight ? nearest : Infinity;
    if (!moved && mask === uploadedMask) return;
    uploadedMask = mask;
    const { mesh } = water;
    mesh.visible = mask !== 0;
    mesh.count = 0;
    for (let i = 0; i < tiles.length; ++i) {
      if (mask & (1 << i)) {
        _repMatrix.makeTranslation(tiles[i].fallback.position);
        mesh.setMatrixAt(mesh.count++, _repMatrix);
      }
    }
    if (mesh.count) {
      mesh.instanceMatrix.needsUpdate = true;
      // Three sorts transparent blocks by the bounds of the current instances.
      mesh.computeBoundingSphere();
    }
  };
  updateTiles(engine.cameras.active, null);

  let fallbackShown = true;
  const showFallback = () => {
    if (fallbackShown) return;
    fallbackShown = true;
    for (const { fallback } of tiles) group.add(fallback);
  };
  const removeFallback = () => {
    if (!fallbackShown) return;
    fallbackShown = false;
    for (const { fallback } of tiles) group.remove(fallback);
  };

  const textureUrls = () => [
    textureToUrl(scene.surfaceName || "liquidTiles/BlueWater"),
    textureToUrl(scene.envMapName || "special/lush_env"),
  ];
  const stopTextures = engine.prepareTextureWithHost(
    ({ renderer }, signal, textureAssets) => {
      showFallback();
      const anisotropy = renderer.capabilities.getMaxAnisotropy();
      return loadTextures(
        textureUrls(),
        renderer,
        (texture) => setupWaterTexture(texture, anisotropy),
        signal,
        textureAssets,
      );
    },
    ([baseTexture, envMapTexture], host) => {
      const material = createWaterMaterial({
        opacity: scene.surfaceOpacity,
        waveMagnitude: scene.waveMagnitude,
        envMapIntensity: scene.envMapIntensity,
        liquidType: scene.liquidType,
        baseTexture,
        envMapTexture,
      });
      const mesh = new InstancedMesh(surfaceGeometry, material, 9);
      mesh.frustumCulled = false;
      mesh.renderOrder = -1;
      removeFallback();
      group.add(mesh);
      water = { mesh, material };
      material.uniforms.uTime.value = getWaterTime();
      const stopShading = bindWaterShading(
        engine,
        mesh,
        material,
        textureUrls()[0],
        body,
        entity.modernSurface,
        () => riverDistance,
      );
      uploadedMask = -1;
      updateTiles(engine.cameras.active, host.scene.fog);
      engine.invalidate();
      return () => {
        stopShading?.();
        group.remove(mesh);
        mesh.dispose();
        material.dispose();
        water = null;
        showFallback();
      };
    },
    (error: unknown) => {
      // Like a shape that fails to load: draw nothing.
      log.error("water textures failed: %o", error);
      removeFallback();
      engine.invalidate();
    },
    textureUrls,
  );

  return combineCleanups(
    () => {
      stopTextures();
      removeFallback();
      fallbackMaterial.dispose();
      surfaceGeometry.dispose();
    },
    engine.scheduler.add(FramePriority.WaterVisibility, ({ scene }) => {
      updateTiles(engine.cameras.active, scene.fog);
      if (water) water.material.uniforms.uTime.value = getWaterTime();
    }),
  );
}

/**
 * A WaterBlock with Tribes 2-accurate animation.
 *
 * The water surface uses a custom shader that replicates the original Torque
 * engine's multi-pass rendering:
 * - Dual cross-faded base textures with 30° rotation
 * - Sinusoidal wave displacement
 * - Environment map reflection with animated UVs
 *
 * Water tiling follows Torque's FluidQuadTree.cc behavior:
 * - Determines camera's terrain "rep" via I = (s32)(m_Eye.X / 2048.0f)
 * - Draws the visible portion of the 3x3 grid centered on that rep as
 *   one instanced mesh sharing a single material and animation
 *
 * Until its textures load, each rep is a cyan wireframe.
 */
export function createWaterView(
  entity: WaterBlockEntity,
  engine: GameEngine,
): EntityView {
  let scene = entity.waterData;
  const root = new Group();
  root.name = entity.id;
  const group = new Group();
  root.add(group);

  const position = torqueToThree(scene.transform.position);
  const scale = torqueToThree(scene.scale);
  const [scaleX, scaleY, scaleZ] = scale;
  const boxCenter: Vec3Tuple = [
    position[0] + scaleX / 2,
    position[1] + scaleY / 2,
    position[2] + scaleZ / 2,
  ];
  const body = waterInfoFor(scene);
  // Register the water body for projectile collision and the underwater
  // screen filter. Surface = position.z + scale.z (WaterBlock's mSurfaceZ).
  // Keyed by ghost: a map's several water blocks all register, and one
  // going away doesn't wipe the others.
  let bodyId = `ghost:${scene.ghostIndex}`;
  setWaterBody(bodyId, body);

  return {
    root,
    update(next) {
      if (
        next.renderType !== "WaterBlock" ||
        next.modernSurface !== entity.modernSurface ||
        !sameSurface(scene, next.waterData)
      )
        return false;
      if (next.waterData !== scene) {
        setWaterBody(bodyId, null);
        scene = next.waterData;
        bodyId = `ghost:${scene.ghostIndex}`;
        setWaterBody(bodyId, waterInfoFor(scene));
      }
      return true;
    },
    dispose: combineCleanups(
      () => setWaterBody(bodyId, null),
      bindWaterSurface(group, entity, body, engine),
      // Debug wireframe showing the actual water block bounds.
      reaction(settingsStore, selectDebugMode, (debugMode) => {
        if (!debugMode) return;
        const geometry = new BoxGeometry(scaleX, scaleY, scaleZ);
        const material = new MeshBasicMaterial({
          color: "#00fbff",
          wireframe: true,
        });
        const box = new Mesh(geometry, material);
        box.position.fromArray(boxCenter);
        group.add(box);
        engine.invalidate();
        return () => {
          group.remove(box);
          geometry.dispose();
          material.dispose();
          engine.invalidate();
        };
      }),
      showWhileDebugTourTarget(group, entity.id, () => {
        const lines = createDebugBounds(scale);
        lines.position.fromArray(boxCenter);
        return lines;
      }),
    ),
  };
}
