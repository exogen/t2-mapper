import { trackWeatherMaterial } from "./weatherShaders";
import { volumeFogUniforms } from "../modern/volumetricFogShader";
import {
  type BufferGeometry,
  Color,
  CubeTexture,
  Group,
  Mesh,
  ShaderMaterial,
  SRGBColorSpace,
  Vector4,
  type Camera,
  type IUniform,
  type Object3D,
  type Texture,
} from "three";
import { FALLBACK_TEXTURE_URL, textureToUrl } from "../loaders";
import { createLogger } from "../logger";
import type { Color3, SceneSky } from "../scene/types";
import {
  resetShapeEnvMap,
  setShapeEnvMap,
  shapeEnvMapUniforms,
} from "../shapeMaterial";
import { glslColorSpace, toneMapDisplayColor } from "../shaderUtils";
import { computeSkyFogBands, skyFogAlphaGlsl } from "../skyFogBands";
import { engineStore } from "../state/engineStore";
import { streamClock } from "../state/streamPlaybackStore";
import { commandCircuitStore } from "../state/commandCircuitStore";
import type { SkyEntity } from "../state/gameEntityTypes";
import {
  selectDebugMode,
  selectFogEnabled,
  selectSkyRendering,
} from "../graphicsSettings";
import { settingsStore } from "../state/settingsStore";
import {
  loadBitmapTexture,
  retainBitmapTexture,
} from "../assets/bitmapTextures";
import { loadHtmlTexture, retainHtmlTexture } from "../assets/htmlTextures";
import type { SceneAssets } from "../assets/sceneAssets";
import { setupTexture } from "../textureUtils";
import {
  sunHazeUniforms,
  waterLightUniforms,
} from "../modern/outdoorAtmosphere";
import { skyPaintMode } from "../modern/skyPaint";
import { publishOutdoorSky } from "./skyState";
import { SkyRadiance } from "../modern/skyRadiance";
import { skySunUniforms } from "../modern/skySun";
import { acquireFullscreenTriangle } from "./sharedGpuResources";
import { startCloudLayers } from "./cloudLayers";
import { loadSharedDetailMapList } from "./detailMapList";
import { createDynamicFog } from "./dynamicFog";
import type { EntityView } from "./entityViews";
import {
  fogStateFromScene,
  updateFogPercentages,
  type FogState,
} from "./fogState";
import { FramePriority } from "./framePriority";
import { combineCleanups, reaction, type Cleanup } from "./storeReaction";
import type { GameEngine } from "./gameEngine";

const log = createLogger("Sky");

/**
 * Convert a Color3 to [sRGB Color, linear Color].
 */
function color3ToThree(c: Color3): [Color, Color] {
  return [
    new Color().setRGB(c.r, c.g, c.b),
    new Color().setRGB(c.r, c.g, c.b).convertSRGBToLinear(),
  ];
}

/**
 * What the sky follows besides its own data: the viewer's fog setting
 * and the command circuit's top-down view, which disables fog and the
 * sky domes.
 */
interface SkyMode {
  fogSetting: boolean;
  commandCircuit: boolean;
}

function readSkyMode(): SkyMode {
  return {
    fogSetting: selectFogEnabled(settingsStore.getState()),
    commandCircuit: commandCircuitStore.getState().active,
  };
}

/**
 * The settings and command circuit stores as one, for `reaction`.
 */
const skyModeStore = {
  getState: readSkyMode,
  subscribe(listener: (state: SkyMode, previous: SkyMode) => void) {
    let previous = readSkyMode();
    const notify = () => {
      const state = readSkyMode();
      const last = previous;
      previous = state;
      listener(state, last);
    };
    return combineCleanups(
      settingsStore.subscribe(notify),
      commandCircuitStore.subscribe(notify),
    );
  },
};

/**
 * Whether the scene is fogged: the viewer's setting, off in the command
 * circuit.
 */
function selectSceneFog(mode: SkyMode): boolean {
  return mode.fogSetting && !mode.commandCircuit;
}

const cubeCacheKey = {};

function cubeTextureCache(assets: SceneAssets) {
  return assets.cache<string, Promise<CubeTexture>>(cubeCacheKey, (loading) => {
    void loading.then(
      (texture) => {
        texture.dispose();
        texture.images.length = 0;
      },
      () => {},
    );
  });
}

/**
 * Load a sky box's cube map once per face list and share it.
 * Face images share the same cancellable queue as other scene textures.
 */
function loadSharedCubeTexture(
  files: readonly string[],
  assets: SceneAssets,
): Promise<CubeTexture> {
  const cubeTextures = cubeTextureCache(assets);
  const key = files.join("\n");
  let promise = cubeTextures.get(key);
  if (!promise) {
    promise = Promise.all(
      files.map((url) => loadHtmlTexture(url, assets)),
    ).then((faces) => {
      assets.signal.throwIfAborted();
      const cube = new CubeTexture(faces.map((face) => face.image));
      cube.colorSpace = SRGBColorSpace;
      cube.needsUpdate = true;
      return cube;
    });
    // A failed sky box can be retried later.
    const created = promise;
    void promise.catch(() => {
      if (cubeTextures.get(key) === created) cubeTextures.delete(key);
    });
    cubeTextures.set(key, promise);
  }
  return promise;
}

const NO_FOG_COLOR = new Color(0, 0, 0);

const skyVertexShader = `
  uniform samplerCube skybox;
  uniform vec3 atmosphereSunDirection;
  #include <t2_sun_opening>
  uniform mat4 inverseProjectionMatrix;
  uniform mat4 cameraMatrixWorld;
  varying vec4 vWorldRay;

  void main() {
    vSolarOpening = solarOpening(skybox, atmosphereSunDirection);
    vec4 ray = inverseProjectionMatrix * vec4(position.xy, 1.0, 1.0);
    vWorldRay = vec4(mat3(cameraMatrixWorld) * ray.xyz, ray.w);
    gl_Position = vec4(position.xy, 0.9999, 1.0);
  }
`;

/**
 * What both sky shaders share: the view ray through each pixel and the
 * fogged sky color in display space.
 */
const skyFragmentCommon = `
  uniform vec3 fogColor;
  uniform vec3 skySunlight;
  uniform bool enableFog;
  varying vec4 vWorldRay;

  #include <t2_sky_flash>
  ${skyFogAlphaGlsl}
  #include <t2_sun_haze>
  #include <t2_solar_radiance>
  #include <t2_fog_light>

  // Convert linear to sRGB for display
  // shaderMaterial does NOT get automatic linear->sRGB output conversion
  // Use proper sRGB transfer function (not simplified gamma 2.2) to match Three.js
  ${glslColorSpace}

  vec3 skyRayDirection() {
    return normalize(vWorldRay.xyz / vWorldRay.w);
  }

  vec4 skyFragColor(vec3 linearSkyColor, vec3 direction) {
    // Expose the sampled paint in linear light before the horizon fog blend.
    vec3 exposedSky = linearSkyColor * stormSkyExposure;
    vec3 finalColor;
    if (enableFog) {
      // Tribes2.exe fog/sky boundary (Sky::renderSkyBox, 0x5acb20):
      // the sky is painted fog color, skybox walls are clipped to
      // above the saturation ring, and two alpha-graded pieces of
      // band geometry blend the transition. skyFogAlpha evaluates
      // the same bands analytically per ray.
      float finalFogFactor = skyFogAlpha(direction);
      // Fixed-function GL blended the display-encoded colors.
      vec3 baseFog = torqueLinearToSRGB(fogColor);
      vec3 tint = sunlitFogColor(baseFog, direction, cameraPosition, 1e6);
      if (horizonStrength > 0.0) finalFogFactor = skyAirOpacity(finalFogFactor, direction.y);
      lightFogVolume(finalFogFactor, tint, baseFog, volumeFogFar);
      if (skyPaintMode > 0 && skyPaintCurve.y > 0.0) {
        finalColor = torqueLinearToSRGB(mix(exposedSky, torqueSRGBToLinear(tint), finalFogFactor));
      } else {
        finalColor = mix(torqueLinearToSRGB(exposedSky), tint, finalFogFactor);
      }
    } else {
      finalColor = torqueLinearToSRGB(exposedSky);
    }
    if (stormFlashCount > 0) finalColor = torqueLinearToSRGB(torqueSRGBToLinear(finalColor) + stormSkyLight(direction, linearSkyColor, 0.35, cameraPosition));
    // The blend is already in display space.
    ${toneMapDisplayColor("finalColor")}
    return vec4(finalColor, 1.0);
  }
`;

const skyBoxFragmentShader = `
  uniform samplerCube skybox;
  #include <t2_sky_paint>

  ${skyFragmentCommon}

  void main() {
    vec3 direction = skyRayDirection();
    // Sample skybox - Three.js CubeTexture with SRGBColorSpace auto-converts to linear
    vec4 paint = textureCube(skybox, skySampleDirection(direction));
    vec3 source = solarRadiance(direction, skyWorldSpace ? paint.a : 0.0, true);
    gl_FragColor = skyFragColor(exposeSkyPaint(paint.rgb + source, dot(direction, atmosphereSunDirection), skySunlight), direction);
  }
`;

/**
 * Solid color sky for when useSkyTextures = 0: SkySolidColor (ignoring
 * alpha) with fog at the horizon, using the same fog logic as the sky box.
 */
const solidColorFragmentShader = `
  uniform vec3 skyColor;
  uniform samplerCube skybox;
  #include <t2_sky_paint>

  ${skyFragmentCommon}

  void main() {
    vec3 direction = skyRayDirection();
    vec3 sky = skyWorldSpace ? exposeSkyPaint(textureCube(skybox, direction).rgb, dot(direction, atmosphereSunDirection), skySunlight) : skyColor;
    gl_FragColor = skyFragColor(sky, direction);
  }
`;

/**
 * Per-frame sky material updates, shared by both sky shaders. The camera
 * matrices must come from the CURRENT render camera — a camera captured
 * when the sky is built can be the command circuit's ortho camera, which
 * breaks the ray unprojection permanently. The fog bands depend on the
 * camera height, so they update here too.
 */
function updateSkyFrameUniforms(
  u: Record<string, IUniform>,
  renderCamera: Camera,
  fogState: FogState | undefined,
): void {
  u.inverseProjectionMatrix.value = renderCamera.projectionMatrixInverse;
  u.cameraMatrixWorld.value = renderCamera.matrixWorld;
  if (fogState) {
    const bands = computeSkyFogBands(
      fogState.visibleDistance,
      fogState.fogVolumes,
      renderCamera.position.y,
    );
    (u.fogBands.value as Vector4).set(
      bands.h0,
      bands.h1,
      bands.alpha0,
      bands.alpha1,
    );
    u.skyRadius.value = bands.radius;
  }
}

interface SkyDome {
  mesh: Mesh<BufferGeometry, ShaderMaterial>;
  /**
   * Follow the render camera and the fog (undefined while it's off).
   */
  update(renderCamera: Camera, fogState: FogState | undefined): void;
  dispose(): void;
}

/**
 * A screen-covering triangle at the far plane that unprojects each pixel
 * to its view ray and paints the sky in that direction.
 */
function createSkyDome(
  engine: GameEngine,
  fragmentShader: string,
  skyUniforms: Record<string, IUniform>,
  fogState: FogState | undefined,
): SkyDome {
  const triangle = acquireFullscreenTriangle(engine);
  const camera = engine.cameras.active;
  const material = new ShaderMaterial({
    uniforms: {
      ...skyUniforms,
      ...sunHazeUniforms,
      ...skySunUniforms,
      skySunlight: waterLightUniforms.waterSunColor,
      ...volumeFogUniforms,
      fogColor: { value: fogState?.fogColor ?? NO_FOG_COLOR },
      enableFog: { value: !!fogState },
      inverseProjectionMatrix: { value: camera.projectionMatrixInverse },
      cameraMatrixWorld: { value: camera.matrixWorld },
      fogBands: { value: new Vector4(0, 60, 0, 0) },
      skyRadius: { value: 300 },
    },
    vertexShader: skyVertexShader,
    fragmentShader,
    depthWrite: false,
    depthTest: false,
  });
  trackWeatherMaterial(material);
  const mesh = new Mesh(triangle.geometry, material);
  mesh.renderOrder = -1000;
  mesh.frustumCulled = false;
  return {
    mesh,
    update(renderCamera, fog) {
      const u = material.uniforms;
      u.fogColor.value = fog?.fogColor ?? NO_FOG_COLOR;
      u.enableFog.value = !!fog;
      updateSkyFrameUniforms(u, renderCamera, fog);
    },
    dispose() {
      triangle.release();
      material.dispose();
    },
  };
}

/**
 * Draw `dome` (once it exists) through each frame's render camera.
 */
function updateDomeEachFrame(
  engine: GameEngine,
  dome: () => SkyDome | null,
  currentFog: () => FogState | undefined,
): () => void {
  return engine.scheduler.add(FramePriority.PostCamera, ({ camera }) =>
    dome()?.update(camera, currentFog()),
  );
}

/**
 * Load the sphere-map environment texture (index 6 in the .dml) for shape
 * reflections. This is a dedicated 2D texture, NOT the skybox cubemap.
 * Some maps have broken emap paths (e.g. Katabatic references desert/skies/
 * but file is at ice/skies/) — skip if the texture doesn't resolve.
 */
function bindShapeEnvMap(
  emapName: string | undefined,
  assets: SceneAssets,
): Cleanup {
  if (!emapName) return;
  let binding: { url: string; texture: Texture } | undefined;
  return assets.bindTextures(
    (textures) => {
      const url = textureToUrl(emapName);
      // Some maps' DML contains an invalid path. A white fallback is not an
      // environment map.
      if (url === FALLBACK_TEXTURE_URL) return;
      let active = true;
      const texture = loadBitmapTexture(
        url,
        (loaded) => {
          if (!active) return;
          // The shader blends raw sRGB samples with the lit base color.
          setupTexture(loaded, { noColorSpace: true });
          setShapeEnvMap(loaded);
        },
        undefined,
        textures,
      );
      binding = { url, texture };
      return () => {
        active = false;
        binding = undefined;
        resetShapeEnvMap();
      };
    },
    (textures) => {
      const url = textureToUrl(emapName);
      return binding
        ? binding.url === url &&
            retainBitmapTexture(url, textures, binding.texture.source)
        : url === FALLBACK_TEXTURE_URL;
    },
  );
}

/**
 * The textured sky box from the mission's .dml: drawn once the list and
 * all six faces have loaded (the scene background shows until then),
 * plus the shapes' environment map.
 */
function startSkyBox(
  engine: GameEngine,
  parent: Object3D,
  materialList: string,
  radiance: SkyRadiance,
  currentFog: () => FogState | undefined,
): () => void {
  let active = true;
  let dome: SkyDome | null = null;
  let stopTextures: Cleanup;
  const assets = engine.sceneAssets;

  void loadSharedDetailMapList(materialList, assets).then(
    (detailMapList) => {
      if (!active) return;
      // Cube faces are in +X, -X, +Y, -Y, +Z, -Z order.
      const urls = () =>
        [1, 3, 4, 5, 0, 2].map((index) => textureToUrl(detailMapList[index]!));
      let installedKey: string | undefined;
      stopTextures = combineCleanups(
        bindShapeEnvMap(detailMapList[6], assets),
        assets.bindTextures(
          (textures) => {
            let current = true;
            let releaseSky: Cleanup;
            const files = urls();
            void loadSharedCubeTexture(files, textures).then(
              (skyBox) => {
                if (!current) return;
                radiance.setSource(skyBox);
                dome = createSkyDome(
                  engine,
                  skyBoxFragmentShader,
                  {
                    skybox: radiance.map,
                    skyWorldSpace: radiance.worldSpace,
                    skyPaintCurve: radiance.curve,
                    allowSkySun: radiance.allowSun,
                    skyHasCloudLayers: radiance.hasCloudLayers,
                    skyPaintMode,
                  },
                  currentFog(),
                );
                parent.add(dome.mesh);
                releaseSky = combineCleanups(
                  publishOutdoorSky(engine, skyBox, radiance),
                  reaction(
                    settingsStore,
                    (settings) => selectSkyRendering(settings) !== "original",
                    (enabled) => {
                      if (!enabled) return;
                      let enabledForSource = true;
                      void import("../modern/skyPaintAnalysis")
                        .then(({ skyPaintProfile }) => {
                          if (!enabledForSource || radiance.source !== skyBox)
                            return;
                          const paint = skyPaintProfile(skyBox);
                          radiance.curve.value.copy(paint.curve);
                          radiance.horizon = paint.horizon;
                          radiance.allowSun.value = paint.allowSun;
                          engine.invalidate();
                        })
                        .catch((error: unknown) => {
                          if (enabledForSource)
                            log.warn(
                              "Sky paint analysis unavailable: %o",
                              error,
                            );
                        });
                      return () => {
                        enabledForSource = false;
                        radiance.curve.value.set(0.18, 0, 0, 0);
                        radiance.horizon = null;
                        radiance.allowSun.value = false;
                      };
                    },
                  ),
                );
                installedKey = files.join("\n");
                engine.invalidate();
              },
              (error: unknown) => {
                if (!current) return;
                log.warn("sky box %s failed: %o", materialList, error);
              },
            );
            return () => {
              current = false;
              releaseSky?.();
              installedKey = undefined;
              radiance.setSource(null);
              radiance.horizon = null;
              radiance.allowSun.value = false;
              radiance.curve.value.set(0.18, 0, 0, 0);
              if (dome) {
                parent.remove(dome.mesh);
                dome.dispose();
                dome = null;
              }
            };
          },
          (textures) => {
            const files = urls();
            const key = files.join("\n");
            const retained = files
              .map((url) => retainHtmlTexture(url, textures))
              .every(Boolean);
            if (key !== installedKey || !retained) return false;
            cubeTextureCache(textures);
            return !!textures.adoptCached(cubeCacheKey, key, () => true);
          },
        ),
      );
    },
    // No list, no sky box (the failure is logged where it's loaded).
    () => {},
  );

  return combineCleanups(
    () => {
      active = false;
      stopTextures?.();
    },
    // In debug mode, show sphere map UVs as colors instead of the texture.
    // Left as it is when the sky box goes.
    reaction(settingsStore, selectDebugMode, (debugMode) => {
      shapeEnvMapUniforms.shapeEnvMapDebugUV.value = debugMode;
    }),
    updateDomeEachFrame(engine, () => dome, currentFog),
  );
}

/**
 * The solid color sky (useSkyTextures = 0), drawn right away.
 */
function startSolidColorSky(
  engine: GameEngine,
  parent: Object3D,
  skyColor: Color,
  radiance: SkyRadiance,
  currentFog: () => FogState | undefined,
): () => void {
  radiance.setSource(skyColor);
  const dome = createSkyDome(
    engine,
    solidColorFragmentShader,
    {
      skyColor: { value: skyColor },
      skybox: radiance.map,
      skyWorldSpace: radiance.worldSpace,
      skyPaintCurve: radiance.curve,
      skyPaintMode,
    },
    currentFog(),
  );
  parent.add(dome.mesh);
  return combineCleanups(
    () => {
      parent.remove(dome.mesh);
      dome.dispose();
    },
    publishOutdoorSky(engine, skyColor, radiance),
    updateDomeEachFrame(engine, () => dome, currentFog),
  );
}

function sameSkyAssets(a: SceneSky, b: SceneSky): boolean {
  return (
    a === b ||
    (a.materialList === b.materialList &&
      a.useSkyTextures === b.useSkyTextures &&
      JSON.stringify(a.skySolidColor) === JSON.stringify(b.skySolidColor) &&
      JSON.stringify(a.fogColor) === JSON.stringify(b.fogColor) &&
      JSON.stringify(a.fogVolumes) === JSON.stringify(b.fogVolumes) &&
      JSON.stringify(a.cloudLayers) === JSON.stringify(b.cloudLayers))
  );
}

function skySourceTime(): number {
  const { playback, runtime } = engineStore.getState();
  if (playback.recording) return streamClock.worldTime;
  return runtime.runtime
    ? (Date.now() - runtime.runtime.state.startTime) / 1000
    : 0;
}

/**
 * A mission's Sky: the scene background (fog or sky color), the sky box
 * or solid color sky, its cloud layers, and Torque-style fog. The sky
 * draws its color right away; the sky box and each cloud layer appear as
 * their textures load.
 */
export function createSkyView(
  entity: SkyEntity,
  engine: GameEngine,
): EntityView {
  let { skyData } = entity;
  log.debug(
    "Rendering: materialList=%s, useSkyTextures=%s",
    skyData.materialList,
    skyData.useSkyTextures,
  );
  const root = new Group();
  root.name = entity.id;

  // Skybox textures
  const materialList = skyData.materialList || undefined;
  const useSkyTextures = skyData.useSkyTextures;

  const [skySolidColor, linearSkySolidColor] = color3ToThree(
    skyData.skySolidColor,
  );

  // Parse full fog state from typed scene sky
  const fogState = fogStateFromScene(skyData);
  updateFogPercentages(fogState, skyData, skySourceTime());
  // Register before scene fog and sky content sample the volume densities.
  const updateWeather = engine.scheduler.add(FramePriority.PostCamera, () => {
    const weather = skyData.weather;
    if (!weather) return;
    const now = skySourceTime();
    if (weather.fog || weather.realFog)
      updateFogPercentages(fogState, skyData, now);
    if (
      !settingsStore.getState().renderOnDemand ||
      commandCircuitStore.getState().active
    )
      return;

    const { playback, runtime } = engineStore.getState();
    const clockRunning = playback.recording
      ? playback.status === "playing" && !streamClock.worldPaused
      : !!runtime.runtime;
    if (!clockRunning) return;
    const cloud = weather.cloudStorm;
    const movingClouds =
      cloud &&
      weather.cloudsOn !== false &&
      now < cloud.startTime + cloud.duration;
    const movingFog =
      skyFog &&
      ((weather.realFog && weather.fogOn && skyData.fogVolumes.length > 1) ||
        weather.fog?.some(
          (band) =>
            band.from !== band.to && now < band.startTime + band.duration,
        ));
    if (movingClouds || movingFog) engine.invalidate();
  });

  log.debug(
    "fogState: fogColor=(%s, %s, %s) visibleDistance=%d fogDistance=%d enabled=%s volumes=%d",
    skyData.fogColor.r.toFixed(3),
    skyData.fogColor.g.toFixed(3),
    skyData.fogColor.b.toFixed(3),
    skyData.visibleDistance,
    skyData.fogDistance,
    fogState.enabled,
    fogState.fogVolumes.length,
  );

  // Only fog the sky if we have valid distance parameters
  const selectHasFogParams = (mode: SkyMode) =>
    fogState.enabled && selectSceneFog(mode);
  let skyFog: FogState | undefined;
  const currentFog = () => skyFog;

  // Always run the fog when the mission has fog params. Toggling it only
  // pushes it out of range — this avoids shader recompilation (USE_FOG
  // stays defined, but fog.near/far disable fog).
  const fog = fogState.enabled
    ? createDynamicFog(engine, fogState, selectSceneFog(readSkyMode()))
    : null;

  const solidLuma =
    linearSkySolidColor.r * 0.2126 +
    linearSkySolidColor.g * 0.7152 +
    linearSkySolidColor.b * 0.0722;
  const radiance = new SkyRadiance();
  radiance.fog = fogState;
  radiance.curve.value.set(
    Math.max(0.025, solidLuma),
    useSkyTextures ? 0 : Math.min(1, solidLuma / 0.11),
    0,
    0,
  );
  const startSkyContent = () =>
    combineCleanups(
      materialList && useSkyTextures
        ? startSkyBox(engine, root, materialList, radiance, currentFog)
        : startSolidColorSky(
            engine,
            root,
            linearSkySolidColor,
            radiance,
            currentFog,
          ),
      // Cloud layers render independently of skybox textures
      startCloudLayers(
        engine,
        root,
        skyData,
        currentFog,
        () => skyData,
        skySourceTime,
        radiance,
      ),
      () => engine.invalidate(),
    );

  return {
    root,
    update(next) {
      if (next.renderType !== "Sky" || !sameSkyAssets(next.skyData, skyData))
        return false;
      if (next.skyData !== skyData) {
        skyData = next.skyData;
        Object.assign(fogState, fogStateFromScene(skyData));
        updateFogPercentages(fogState, skyData, skySourceTime());
        engine.invalidate();
      }
      return true;
    },
    dispose: combineCleanups(
      updateWeather,
      reaction(
        settingsStore,
        (s) => s.horizonAtmosphere,
        () => engine.invalidate(),
      ),
      reaction(settingsStore, selectSkyRendering, () => {
        engine.invalidate();
      }),
      () => fog?.dispose(),
      reaction(skyModeStore, selectSceneFog, (enabled) => {
        fog?.setEnabled(enabled);
        engine.invalidate();
      }),
      reaction(skyModeStore, selectHasFogParams, (hasFogParams) => {
        skyFog = hasFogParams ? fogState : undefined;
      }),
      // Set the scene background color directly, so the gap between
      // fogged terrain and the sky box blends correctly.
      engine.withHost(({ scene, renderer }) =>
        reaction(skyModeStore, selectHasFogParams, (hasFogParams) => {
          // Use the linear fog color from fogState (matches terrain fog);
          // three.js handles the display conversion.
          const bgColor = hasFogParams
            ? fogState.fogColor.clone()
            : skySolidColor.clone();
          scene.background = bgColor;
          // Also set the renderer clear color as a fallback
          renderer.setClearColor(bgColor);
          engine.invalidate();
          return () => {
            scene.background = null;
          };
        }),
      ),
      // The camera-centered sky domes and clouds render as garbage from
      // the command circuit's top-down orthographic view; the scene
      // background (sky color) fills the frame instead.
      reaction(
        skyModeStore,
        (mode) => mode.commandCircuit,
        (commandCircuit) => (commandCircuit ? undefined : startSkyContent()),
      ),
    ),
  };
}
