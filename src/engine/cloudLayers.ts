import { trackWeatherMaterial } from "./weatherShaders";
import { volumeFogUniforms } from "../modern/volumetricFogShader";
import {
  BufferAttribute,
  BufferGeometry,
  Color,
  DoubleSide,
  type DataTexture,
  Uint8BufferAttribute,
  Group,
  LinearFilter,
  Mesh,
  NoColorSpace,
  RepeatWrapping,
  ShaderMaterial,
  Vector2,
  Vector3,
  Vector4,
  type Object3D,
  type Texture,
} from "three";
import {
  sunHazeUniforms,
  cloudShadowUniforms,
  waterLightUniforms,
} from "../modern/outdoorAtmosphere";
import { FALLBACK_TEXTURE_URL, textureToUrl } from "../loaders";
import { loadHtmlTexture, retainAssetTexture } from "../assets/htmlTextures";
import { isKtx2TextureUrl, markTextureSamplerUpdate } from "../textureUtils";
import { glslColorSpace, toneMapDisplayColor } from "../shaderUtils";
import type { CloudSkyCapture } from "../modern/cloudSkyCapture";
import { SkyRadiance, SKY_BOTTOM_LAYER } from "../modern/skyRadiance";
import { cloudMapSize, makeCloudMap, skyPaintMode } from "../modern/skyPaint";
import type { acquireCloudShape } from "../modern/skyPaintAnalysis";
import { createLogger } from "../logger";
import { skyCloudStormFrame } from "../scene/skyWeather";
import type { SceneSky } from "../scene/types";
import { computeSkyFogBands, skyFogAlphaGlsl } from "../skyFogBands";
import { worldDeltaSec } from "../state/engineStore";
import {
  isModernRendering,
  selectDebugMode,
  selectSkyRendering,
} from "../graphicsSettings";
import { settingsStore } from "../state/settingsStore";
import { loadSharedDetailMapList, type DetailMapList } from "./detailMapList";
import type { FogState } from "./fogState";
import { FramePriority } from "./framePriority";
import {
  combineCleanups,
  installWhenReady,
  reaction,
  type Cleanup,
} from "./storeReaction";
import { loadTextures } from "./textures";
import type { GameEngine } from "./gameEngine";

const log = createLogger("CloudLayers");

/**
 * Right after the sky dome (renderOrder −1000), ahead of all scene effects.
 */
const CLOUD_RENDER_ORDER = -990;

const GRID_SIZE = 5;
const VERTEX_COUNT = GRID_SIZE * GRID_SIZE;

/**
 * Cloud edge height as percentage of radius.
 * From Tribes 2 sky.cc line 160: setHeights(cloudHeightPer[i], cloudHeightPer[i]-0.05f, 0.05f)
 * Edge height is always 0.05, while center/inner heights vary per layer.
 */
const EDGE_HEIGHT = 0.05;

/** All layers use the same Torque grid. XY carries tiled UVs, Z the radial
 * fade. The vertex shader raises each ring to the current layer's height. */
function createCloudGrid(radius: number) {
  const vertices = new Float32Array(VERTEX_COUNT * 3);
  const indices: number[] = [];
  for (let row = 0; row < GRID_SIZE; row++) {
    for (let col = 0; col < GRID_SIZE; col++) {
      const i = row * GRID_SIZE + col;
      const x = Math.fround((col - 2) * (radius / 2));
      const z = Math.fround((2 - row) * (radius / 2));
      const alpha = 1.3 - Math.sqrt(x * x + z * z) / radius;
      vertices[3 * i] = col;
      vertices[3 * i + 1] = row;
      vertices[3 * i + 2] = alpha < 0.4 ? 0 : alpha > 0.8 ? 1 : alpha;
      if (row < GRID_SIZE - 1 && col < GRID_SIZE - 1) {
        const below = i + GRID_SIZE;
        indices.push(i, below, below + 1, i, below + 1, i + 1);
      }
    }
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(vertices, 3));
  geometry.setIndex(new Uint8BufferAttribute(indices, 1));
  return geometry;
}

/**
 * Setup cloud texture with proper wrapping and filtering.
 * Uses NoColorSpace to pass values through directly without conversion,
 * matching Torque's gamma-space rendering pipeline.
 */
function setupCloudTexture(texture: Texture): void {
  texture.wrapS = RepeatWrapping;
  texture.wrapT = RepeatWrapping;
  texture.minFilter = LinearFilter;
  texture.magFilter = LinearFilter;
  // NoColorSpace: values pass through directly without sRGB conversion.
  // Torque didn't do color space conversion - textures went straight to display.
  texture.colorSpace = NoColorSpace;
  texture.generateMipmaps = false;
  markTextureSamplerUpdate(texture);
}

/**
 * Vertex shader for cloud layer.
 * Passes through position, UV (with offset for scrolling), and alpha.
 * Uses xyww trick to render at far plane like skybox.
 */
const cloudVertexShader = `
  uniform vec4 domeHeights;

  uniform vec2 uvOffset;
  uniform vec2 stormCenter;
  uniform float stormRadius;
  uniform float stormFade;
  uniform bool stormActive;
  uniform vec3 atmosphereSunDirection;
  uniform int upperCloudCount;
  // UV offset, height above this layer in dome radii, storm fade.
  uniform vec4 upperLayers[2];
  uniform vec2 upperStormCenters[2];

  varying vec2 vUv;
  varying float vAlpha;
  varying vec3 vEyeRay;
  varying vec3 vUpperCloud[2];

  float stormAlpha(vec3 point, vec2 center, float fade) {
    point.xz -= center;
    float radial = max(0.0, 1.0 - length(point));
    return fade < 0.0 ? max(radial, -fade) : min(1.0, radial + fade);
  }

  void main() {
    vec2 cell = position.xy - 2.0;
    vec2 radial = abs(cell);
    int ring = min(radial.x, radial.y) == 2.0 ? 3 : int(max(radial.x, radial.y));
    vec2 xz = cell * vec2(0.5, -0.5) * stormRadius;
    vec3 dome = vec3(xz.x, domeHeights[ring], xz.y);
    vUv = position.xy + uvOffset;
    vAlpha = position.z;
    vec3 point = dome / stormRadius;
    if (stormActive) vAlpha *= stormAlpha(point, stormCenter, stormFade);
    // The domes share their rim height. Within the inner grid their
    // separation equals the authored difference between their centers.
    float separation = clamp(2.0 * (1.0 - max(abs(point.x), abs(point.z))), 0.0, 1.0);
    for (int i = 0; i < 2; i++) {
      vUpperCloud[i] = vec3(0.0);
      if (i < upperCloudCount && atmosphereSunDirection.y > 0.0) {
        vec4 layer = upperLayers[i];
        vec3 hit = point + atmosphereSunDirection *
          (layer.z * separation / max(atmosphereSunDirection.y, 0.08));
        float cover = 1.0 - smoothstep(0.5, 0.98, length(hit.xz));
        vUpperCloud[i] = vec3(hit.xz * vec2(2.0, -2.0) + layer.xy,
          cover * stormAlpha(hit, upperStormCenters[i], layer.w));
      }
    }
    // The cloud group is camera-centered, so the local position is the
    // eye ray — used to evaluate the sky fog bands per fragment.
    vEyeRay = dome;

    vec4 pos = projectionMatrix * modelViewMatrix * vec4(dome, 1.0);
    // Set depth to far plane so clouds are always visible and behind other geometry
    gl_Position = pos.xyww;
  }
`;

/**
 * Fragment shader for cloud layer.
 * Both the linear capture and the classic draw use the original texture alpha,
 * dome edge fade and storm coverage.
 */
const cloudFragmentShader = `
  #include <t2_sky_flash>
  uniform sampler2D cloudTexture;
  uniform bool cloudArtworkFlipY;
  uniform sampler2D cloudOcclusion;
  uniform sampler2D upperCloudOpacity;
  uniform ivec2 upperCloudChannels;
  uniform int upperCloudCount;
  uniform bool hasCloudOcclusion;
  uniform bool cloudRadiancePass;
  uniform vec3 cloudSunColor;
  #include <t2_sky_paint>
  ${glslColorSpace}
  uniform float debugMode;
  uniform int layerIndex;
  uniform vec3 cloudFogColor;
  uniform bool cloudFogEnabled;

  varying vec2 vUv;
  varying float vAlpha;
  varying vec3 vEyeRay;
  varying vec3 vUpperCloud[2];

  ${skyFogAlphaGlsl}
  #include <t2_sun_haze>
  #include <t2_fog_light>

  float transmission(int channel, vec3 projected) {
    float cover = texture2D(upperCloudOpacity, projected.xy)[channel];
    return 1.0 - projected.z * cover;
  }

  // Debug grid using screen-space derivatives for sharp, anti-aliased lines
  float debugGrid(vec2 uv, float gridSize, float lineWidth) {
    vec2 scaledUV = uv * gridSize;
    vec2 grid = abs(fract(scaledUV - 0.5) - 0.5) / fwidth(scaledUV);
    float line = min(grid.x, grid.y);
    return 1.0 - min(line / lineWidth, 1.0);
  }

  void main() {
    vec2 artworkUv = cloudArtworkFlipY ? vec2(vUv.x, 1.0 - vUv.y) : vUv;
    vec4 texColor = texture2D(cloudTexture, artworkUv);

    // Tribes 2 uses GL_MODULATE: final = texture × vertex color
    // Vertex color is white with varying alpha, so:
    // Final RGB = Texture RGB × 1.0 = Texture RGB
    // Final Alpha = Texture Alpha × Vertex Alpha
    float finalAlpha = texColor.a * vAlpha;
    vec3 color = texColor.rgb;
    #include <t2_cloud_light>

    // Debug mode: overlay R/G/B grid for layers 0/1/2
    if (debugMode > 0.5) {
      float gridIntensity = debugGrid(vUv, 4.0, 1.5);
      vec3 gridColor;
      if (layerIndex == 0) {
        gridColor = vec3(1.0, 0.0, 0.0); // Red
      } else if (layerIndex == 1) {
        gridColor = vec3(0.0, 1.0, 0.0); // Green
      } else {
        gridColor = vec3(0.0, 0.0, 1.0); // Blue
      }
      color = mix(color, gridColor, gridIntensity * 0.5);
    }

    // Tribes2.exe renders the fog bands OVER the clouds
    // (Sky::renderSkyBox: walls -> clouds -> band strip/fan), and clips
    // cloud quads below the fog line. Blending each fragment toward the
    // fog color by the band alpha reproduces both: at the fog line the
    // cloud matches the fog backdrop exactly and vanishes.
    if (cloudFogEnabled) {
      vec3 direction = normalize(vEyeRay);
      float band = skyFogAlpha(direction);
      vec3 tint = sunlitFogColor(cloudFogColor, direction, cameraPosition, 1e6);
      if (horizonStrength > 0.0) band = skyAirOpacity(band, direction.y);
      lightFogVolume(band, tint, cloudFogColor, volumeFogFar);
      color = skyPaintMode > 0 && skyPaintCurve.y > 0.0
        ? torqueLinearToSRGB(mix(torqueSRGBToLinear(color), torqueSRGBToLinear(tint), band))
        : mix(color, tint, band);
    }
    // Keep cloud alpha: the backdrop already contains the same fog blend.
    // Attenuating alpha here as well would fade the cloud twice.

    // Output clouds with texture color and combined alpha
    ${toneMapDisplayColor("color")}
    gl_FragColor = vec4(color, finalAlpha);
  }
`;

/**
 * Sky fog band uniforms shared by all cloud layers, updated once per
 * frame. Safe to share by reference: each layer's material is built with
 * these very objects.
 */
interface CloudBandUniforms {
  fogBands: { value: Vector4 };
  skyRadius: { value: number };
  cloudFogColor: { value: Vector3 };
  cloudFogEnabled: { value: boolean };
  skyPaintCurve: { value: Vector4 };
  cloudRadiancePass: { value: boolean };
  upperCloudOpacity: { value: DataTexture | null };
}

interface CloudLayerConfig {
  texture: string;
  height: number;
  speed: number;
}

/**
 * DML file indices:
 * 0-5: Skybox faces
 * 6: Environment map
 * 7+: Cloud layer textures
 */
const CLOUD_TEXTURE_START_INDEX = 7;

/**
 * Extract cloud layer configurations from the DML (indices 7+).
 */
function cloudLayerConfigs(
  detailMapList: DetailMapList,
  scene: SceneSky,
): CloudLayerConfig[] {
  const result: CloudLayerConfig[] = [];
  for (let i = 0; i < 3; i++) {
    const texture = detailMapList[CLOUD_TEXTURE_START_INDEX + i];
    if (texture) {
      result.push({
        texture,
        height: scene.cloudLayers[i]?.heightPercent ?? [0.35, 0.25, 0.2][i],
        speed: scene.cloudLayers[i]?.speed ?? [0.0001, 0.0002, 0.0003][i],
      });
    }
  }
  return result;
}

/**
 * Wind direction from windVelocity.
 * Torque uses Z-up with windVelocity (x, y, z) where Y is forward.
 * Our cloud geometry has UV U along world X, UV V along world Z.
 * Rotate 90 degrees clockwise to match Torque's coordinate system.
 */
function cloudWindDirection(scene: SceneSky, direction: Vector2): Vector2 {
  const { x, y } = scene.weather?.renderWind ?? scene.windVelocity;
  // Rotate 90 degrees clockwise: (x, y) -> (y, -x).
  return direction.set(y, -x).normalize();
}

interface CloudLayer {
  mesh: Mesh<BufferGeometry, ShaderMaterial>;
  speed: number;
  height: number;
  index: number;
  /**
   * The scroll offset, wrapped to [0, 1).
   */
  offset: Vector2;
  capturedOffset: Vector2;
  artwork: Texture;
  opacity: ReturnType<typeof acquireCloudShape>;
}

// The existing world-shadow atlas stores the three DML layers in A, R, G.
function opacityChannel(layer: number) {
  return (layer + 3) % 4;
}

/** Bind only higher, visible layers with real opacity data. Load order and
 * DML draw order can both differ from the order of the authored heights. */
function bindUpperClouds(layers: CloudLayer[]) {
  for (const receiver of layers) {
    const uniforms = receiver.mesh.material.uniforms;
    let count = 0;
    for (const caster of layers) {
      const upper = caster.mesh.material.uniforms;
      if (
        caster.height <= receiver.height ||
        !caster.mesh.visible ||
        !upper.cloudOcclusion.value
      )
        continue;
      uniforms.upperCloudChannels.value.setComponent(
        count,
        opacityChannel(caster.index),
      );
      uniforms.upperLayers.value[count].set(
        caster.offset.x,
        caster.offset.y,
        caster.height - receiver.height,
        upper.stormActive.value ? upper.stormFade.value : 1,
      );
      uniforms.upperStormCenters.value[count].copy(upper.stormCenter.value);
      count++;
    }
    uniforms.upperCloudCount.value = count;
  }
}

/**
 * A single cloud layer's domed mesh, once its texture has loaded.
 */
function createCloudLayer(
  geometry: BufferGeometry,
  texture: Texture,
  config: CloudLayerConfig,
  radius: number,
  layerIndex: number,
  bandUniforms: CloudBandUniforms,
  offset: Vector2,
): CloudLayer {
  // Torque places each corner in the plane of its three neighbors.
  const edge = Math.fround(radius * EDGE_HEIGHT);
  const inner = Math.fround(radius * (config.height - EDGE_HEIGHT));
  const material = new ShaderMaterial({
    uniforms: {
      ...sunHazeUniforms,
      ...volumeFogUniforms,
      cloudTexture: { value: texture },
      // KTX2 cannot flip at upload. Sample it in the original artwork's
      // orientation while keeping the cloud geometry and wind in world space.
      cloudArtworkFlipY: { value: !texture.flipY },
      cloudSunColor: waterLightUniforms.waterSunColor,
      skyPaintMode,
      skyPaintCurve: bandUniforms.skyPaintCurve,
      cloudRadiancePass: bandUniforms.cloudRadiancePass,
      cloudOcclusion: { value: null },
      hasCloudOcclusion: { value: false },
      upperCloudCount: { value: 0 },
      upperCloudOpacity: bandUniforms.upperCloudOpacity,
      upperCloudChannels: { value: new Vector2() },
      upperLayers: { value: [new Vector4(), new Vector4()] },
      upperStormCenters: { value: [new Vector2(), new Vector2()] },
      uvOffset: { value: offset },
      stormCenter: { value: new Vector2(0, 0) },
      stormRadius: { value: radius },
      domeHeights: {
        value: new Vector4(
          radius * config.height,
          inner,
          edge,
          2 * edge - inner,
        ),
      },
      stormFade: { value: 0 },
      stormActive: { value: false },
      debugMode: { value: selectDebugMode(settingsStore.getState()) ? 1 : 0 },
      layerIndex: { value: layerIndex },
      // Shared objects — live-updated by the cloud layers each frame.
      fogBands: bandUniforms.fogBands,
      skyRadius: bandUniforms.skyRadius,
      cloudFogColor: bandUniforms.cloudFogColor,
      cloudFogEnabled: bandUniforms.cloudFogEnabled,
    },
    vertexShader: cloudVertexShader,
    fragmentShader: cloudFragmentShader,
    transparent: true,
    depthWrite: false,
    side: DoubleSide,
  });
  trackWeatherMaterial(material);
  const mesh = new Mesh(geometry, material);
  mesh.frustumCulled = false;
  // In this height range only the four corners can dip below the horizon.
  // Even there their depth is less than their horizontal radius, so their
  // triangles stay on the side faces. Custom domes outside it draw on all six.
  if (!(config.height >= EDGE_HEIGHT && config.height <= 1)) {
    mesh.layers.enable(SKY_BOTTOM_LAYER);
  }
  // The engine draws the sky box and then its cloud layers in fixed
  // index order, each blended over the last, BEFORE anything in the
  // scene (Sky::renderSkyBox). Distinct renderOrder per layer pins that
  // order — with a shared renderOrder, three.js's transparent depth sort
  // is degenerate for camera-centered meshes and the blend order can
  // flip with view angle (visible cloud "popping"). They must also sort
  // ahead of every default-order transparent effect: those write no
  // depth, so clouds drawn after them blend over bolts, particles and
  // explosion shapes, which then all but vanish against the sky.
  mesh.renderOrder = CLOUD_RENDER_ORDER + layerIndex;
  return {
    mesh,
    index: layerIndex,
    capturedOffset: new Vector2(),
    artwork: texture,
    opacity: null,
    speed: config.speed,
    height: config.height,
    offset,
  };
}

/**
 * The sky's cloud layers as domed meshes, matching the Tribes 2 cloud
 * rendering system: up to three layers from the sky's .dml (indices 7+),
 * each drawn as soon as its own texture loads, centered on the render
 * camera and scrolling with the wind. `currentFog` is the fog state
 * while fog is on — it drives the fog band overlay.
 */
export function startCloudLayers(
  engine: GameEngine,
  parent: Object3D,
  scene: SceneSky,
  currentFog: () => FogState | undefined,
  currentSky: () => SceneSky,
  currentTime: () => number,
  radiance = new SkyRadiance(),
): () => void {
  const materialList = scene.materialList || undefined;

  // From Tribes 2 sky.cc line 1170: mRadius = visibleDistance * 0.95
  const visibleDistance =
    scene.visibleDistance > 0 ? scene.visibleDistance : 500;
  const radius = visibleDistance * 0.95;

  const windDirection = new Vector2();

  // Directly rendered clouds share the camera's fog bands. The radiance
  // capture applies fog once when the finished sky is displayed.
  const bandUniforms: CloudBandUniforms = {
    skyPaintCurve: radiance.curve,
    cloudRadiancePass: { value: false },
    upperCloudOpacity: { value: null },
    fogBands: { value: new Vector4(0, 60, 0, 0) },
    skyRadius: { value: 300 },
    cloudFogColor: { value: new Vector3(0.5, 0.5, 0.5) },
    cloudFogEnabled: { value: false },
  };

  // The mission supplies display-encoded fog. The linear sky capture applies
  // it once when the finished sky is displayed.
  const { r: fogR, g: fogG, b: fogB } = scene.fogColor;
  bandUniforms.cloudFogColor.value.set(fogR, fogG, fogB);

  // Follows the camera; added once the .dml lists any cloud layers.
  const group = new Group();
  const layers: CloudLayer[] = [];
  let grid: BufferGeometry | undefined;
  const shadowLayers = [new Vector4(), new Vector4(), new Vector4()];
  const shadowMeans = new Vector3();
  let shadowMap: DataTexture | null = null;
  let shadowMapDirty = false;
  let projectingShadows = false;
  function invalidateShadowMap() {
    shadowMapDirty = true;
    bandUniforms.upperCloudOpacity.value = null;
    if (cloudShadowUniforms.cloudShadowLayers.value === shadowLayers) {
      cloudShadowUniforms.cloudShadowTexture.value = null;
      cloudShadowUniforms.cloudShadowFlipY.value = false;
    }
    shadowMeans.set(0, 0, 0);
    for (const layer of shadowLayers) layer.w = 0;
  }
  function updateShadowMap() {
    if (!shadowMapDirty) return;
    shadowMapDirty = false;
    // A single first layer already has its filtered opacity in alpha.
    if (!layers.some((layer) => layer.index > 0 && layer.opacity)) {
      shadowMap?.dispose();
      shadowMap = null;
      return;
    }
    shadowMap ??= makeCloudMap(
      new Uint8Array(cloudMapSize * cloudMapSize * 4),
      "World cloud opacity",
    );
    const pixels = shadowMap.image.data!;
    pixels.fill(0);
    for (const { index, opacity } of layers) {
      if (!opacity) continue;
      const src = opacity.map.image.data!;
      const channel = opacityChannel(index);
      for (let i = 0; i < pixels.length; i += 4)
        pixels[i + channel] = src[i + 3];
    }
    shadowMap.needsUpdate = true;
  }
  function updateShadowProjections(radiusNow: number) {
    projectingShadows = true;
    updateShadowMap();
    const first = layers.find((layer) => layer.index === 0);
    const filteredShadow =
      radiance.curve.value.y > 0 ? (shadowMap ?? first?.opacity?.map) : null;
    const sunDir = sunHazeUniforms.atmosphereSunDirection.value;
    const sunOffset = 2 / Math.max(sunDir.y, 0.05);
    bandUniforms.upperCloudOpacity.value = filteredShadow ?? null;
    cloudShadowUniforms.cloudShadowTexture.value =
      filteredShadow ?? first?.artwork ?? null;
    cloudShadowUniforms.cloudShadowFlipY.value =
      !filteredShadow && !!first && !first.artwork.flipY;
    cloudShadowUniforms.cloudShadowRadius.value = radiusNow;
    cloudShadowUniforms.cloudShadowLayers.value = shadowLayers;
    cloudShadowUniforms.cloudMeanOpacity.value = shadowMeans;
    for (const { mesh, index, height, offset, opacity } of layers) {
      const projection = shadowLayers[index];
      shadowMeans.setComponent(
        index,
        filteredShadow && opacity ? opacity.meanOpacity : 0,
      );
      projection.set(
        offset.x + height * sunDir.x * sunOffset,
        offset.y - height * sunDir.z * sunOffset,
        radiusNow * height,
        0,
      );
      const casts = filteredShadow ? !!opacity : index === 0;
      if (!casts || !group.visible || !mesh.visible) continue;
      // Regional coverage keeps the camera-centered storm from dragging shadows.
      const uniforms = mesh.material.uniforms;
      if (uniforms.stormActive.value) {
        const center: Vector2 = uniforms.stormCenter.value;
        const radial = Math.max(0, 1 - Math.hypot(center.x, center.y, height));
        const fade: number = uniforms.stormFade.value;
        projection.w =
          fade < 0 ? Math.max(radial, -fade) : Math.min(1, radial + fade);
      } else {
        projection.w = 1;
      }
    }
  }
  function releaseShadowMap() {
    projectingShadows = false;
    invalidateShadowMap();
    shadowMap?.dispose();
    shadowMap = null;
  }
  let capture: CloudSkyCapture | null = null;
  let captureClass: typeof CloudSkyCapture | undefined;
  let requestedCapture = false;
  let refresh = true;
  const capturedSun = new Vector3();
  const capturedLight = new Color();
  let capturedStorm: NonNullable<SceneSky["weather"]>["cloudStorm"];
  let capturedStormTick = -1;
  const releaseCapture = () => {
    if (!capture) return;
    capture.renderer.domElement.removeEventListener(
      "webglcontextrestored",
      requestCapture,
    );
    parent.add(group);
    radiance.useCapture(null);
    capture.dispose();
    capture = null;
    bandUniforms.cloudRadiancePass.value = false;
  };
  function requestCapture() {
    refresh = true;
  }
  let cloudCount = 0;
  let active = true;
  const textureTasks: Cleanup[] = [];
  const assets = engine.sceneAssets;

  if (materialList) {
    void loadSharedDetailMapList(materialList, assets).then(
      (detailMapList) => {
        if (!active) return;
        const configs = cloudLayerConfigs(detailMapList, scene);
        if (configs.length === 0) return;
        cloudCount = configs.length;
        parent.add(group);
        configs.forEach((config, layerIndex) => {
          // Animation state belongs to the view, not its temporary GPU mesh.
          const offset = new Vector2();
          const textureUrls = () => {
            const url = textureToUrl(config.texture);
            // The general white placeholder would cover the entire sky.
            return url === FALLBACK_TEXTURE_URL ? [] : [url];
          };
          textureTasks.push(
            engine.prepareTextureWithHost(
              async ({ renderer }, signal, textures) => {
                const [url] = textureUrls();
                if (!url) return;
                const [texture] = await loadTextures(
                  [url],
                  renderer,
                  setupCloudTexture,
                  signal,
                  textures,
                );
                return { texture, url };
              },
              (loaded) => {
                if (!loaded) return;
                const { texture, url } = loaded;
                const layer = createCloudLayer(
                  (grid ??= createCloudGrid(radius)),
                  texture,
                  config,
                  radius,
                  layerIndex,
                  bandUniforms,
                  offset,
                );
                const stopLight = reaction(
                  settingsStore,
                  selectSkyRendering,
                  (mode) => {
                    refresh = true;
                    const uniforms = layer.mesh.material.uniforms;
                    uniforms.upperCloudCount.value = 0;
                    if (mode !== "lit") return;
                    const readable =
                      isKtx2TextureUrl(url) && !texture.flipY
                        ? loadHtmlTexture(url, assets.textures)
                        : texture;
                    return installWhenReady(
                      Promise.all([
                        import("../modern/skyPaintAnalysis"),
                        readable,
                      ]),
                      ([{ acquireCloudShape }, image]) => {
                        const opacity = acquireCloudShape(image);
                        if (!opacity) return;
                        layer.opacity = opacity;
                        invalidateShadowMap();
                        uniforms.cloudOcclusion.value = opacity.map;
                        uniforms.hasCloudOcclusion.value = true;
                        refresh = true;
                        engine.invalidate();
                        return () => {
                          layer.opacity = null;
                          invalidateShadowMap();
                          uniforms.cloudOcclusion.value = null;
                          uniforms.hasCloudOcclusion.value = false;
                          opacity.release();
                        };
                      },
                      (error: unknown) =>
                        log.warn(
                          "Cloud opacity analysis unavailable: %o",
                          error,
                        ),
                    );
                  },
                );
                group.add(layer.mesh);
                layers.push(layer);
                radiance.hasCloudLayers.value = true;
                engine.invalidate();
                return () => {
                  invalidateShadowMap();
                  refresh = true;
                  stopLight();
                  group.remove(layer.mesh);
                  layer.mesh.material.dispose();
                  const index = layers.indexOf(layer);
                  if (index !== -1) layers.splice(index, 1);
                  if (!layers.length) {
                    radiance.hasCloudLayers.value = false;
                    grid?.dispose();
                    grid = undefined;
                    releaseCapture();
                  }
                };
              },
              (error: unknown) =>
                log.warn("cloud texture %s failed: %o", config.texture, error),
              textureUrls,
              retainAssetTexture,
            ),
          );
        });
      },
      // No list, no clouds (the failure is logged where it's loaded).
      () => {},
    );
  }

  return combineCleanups(
    () => {
      active = false;
      for (const stop of textureTasks) stop?.();
      textureTasks.length = 0;
      releaseCapture();
      releaseShadowMap();
      group.removeFromParent();
      for (const { mesh } of layers) mesh.material.dispose();
      grid?.dispose();
      layers.length = 0;
    },
    reaction(settingsStore, selectDebugMode, (debugMode) => {
      for (const { mesh } of layers)
        mesh.material.uniforms.debugMode.value = debugMode ? 1 : 0;
    }),
    engine.scheduler.add(FramePriority.PostCamera, (frame) => {
      if (!layers.length) {
        if (projectingShadows) releaseShadowMap();
        return;
      }
      const { camera, delta, renderer } = frame;
      const sky = currentSky();
      const currentDistance =
        sky.visibleDistance > 0 ? sky.visibleDistance : 500;
      group.scale.setScalar(currentDistance / visibleDistance);
      group.visible = sky.weather?.cloudsOn !== false;
      cloudWindDirection(sky, windDirection);
      const storm = sky.weather?.cloudStorm;
      const time = storm ? currentTime() : 0;
      const { x: windX, y: windY } =
        sky.weather?.renderWind ?? sky.windVelocity;
      const windAxis = Math.max(Math.abs(windX), Math.abs(windY));
      const settings = settingsStore.getState();
      const modern = isModernRendering(settings);
      const mOffset = settings.animationEnabled
        ? (worldDeltaSec(delta) * 1000) / 32
        : 0;
      let hasVisibleLayer = false;
      for (const { mesh, index, speed, offset } of layers) {
        offset.x += windDirection.x * speed * mOffset;
        offset.y += windDirection.y * speed * mOffset;
        offset.x -= Math.floor(offset.x);
        offset.y -= Math.floor(offset.y);
        const frame =
          storm && skyCloudStormFrame(storm, index, cloudCount, time);
        mesh.visible = frame ? frame.visible : true;
        if (mesh.visible) hasVisibleLayer = true;
        mesh.material.uniforms.stormActive.value = !!frame;
        if (storm && frame?.visible) {
          // The storm center is in world axes, independently of UV scrolling.
          // Retail starts on the opposite Y side when Y is the dominant axis.
          const sign =
            (speed < 0 ? -1 : 1) *
            (storm.state === 1 ? 1 : -1) *
            (Math.abs(windX) < Math.abs(windY) ? -1 : 1);
          const distance = frame.center * sign;
          mesh.material.uniforms.stormCenter.value.set(
            windAxis && speed ? (windX * distance) / windAxis : distance,
            windAxis && speed ? (-windY * distance) / windAxis : 0,
          );
          mesh.material.uniforms.stormFade.value = frame.fade;
        }
      }
      if (modern) updateShadowProjections(currentDistance * 0.95);
      else if (projectingShadows) releaseShadowMap();
      // A camera turn never invalidates the world-space sky. Refresh when
      // cloud motion is visible in a 256px tile or the lighting changes.
      const source = radiance.source;
      const skyMode = modern ? selectSkyRendering(settings) : "original";
      if (!group.visible || !hasVisibleLayer) {
        releaseCapture();
        return;
      }
      const modernSky =
        source &&
        radiance.curve.value.y &&
        skyMode !== "original" &&
        !selectDebugMode(settings);
      const supportsCapture =
        modernSky && renderer.extensions.has("EXT_color_buffer_float");
      if (supportsCapture && !requestedCapture) {
        requestedCapture = true;
        void import("../modern/cloudSkyCapture").then(
          ({ CloudSkyCapture }) => {
            if (!active) return;
            captureClass = CloudSkyCapture;
            if (selectSkyRendering(settingsStore.getState()) !== "original")
              engine.invalidate();
          },
          (error: unknown) => {
            if (active) log.warn("Cloud sky capture unavailable: %o", error);
          },
        );
      }
      if (!supportsCapture || !captureClass) {
        releaseCapture();
        // Only the direct dome follows the camera (Torque sky.cc:633).
        group.position.copy(camera.position);
        const fog = currentFog();
        bandUniforms.cloudFogEnabled.value = !!fog;
        if (fog) {
          const bands = computeSkyFogBands(
            fog.visibleDistance,
            fog.fogVolumes,
            camera.position.y,
          );
          bandUniforms.fogBands.value.set(
            bands.h0,
            bands.h1,
            bands.alpha0,
            bands.alpha1,
          );
          bandUniforms.skyRadius.value = bands.radius;
        }
        if (modernSky && skyMode === "lit") bindUpperClouds(layers);
        return;
      }
      if (
        !capture ||
        capture.renderer !== renderer ||
        capture.source !== source
      ) {
        releaseCapture();
        capture = new captureClass(renderer, source);
        renderer.domElement.addEventListener(
          "webglcontextrestored",
          requestCapture,
        );
        refresh = true;
      }
      const sun = sunHazeUniforms.atmosphereSunDirection.value;
      const light = waterLightUniforms.waterSunColor.value;
      const tick = storm
        ? Math.floor(Math.min(time, storm.startTime + storm.duration) * 12)
        : -1;
      if (
        refresh ||
        !radiance.worldSpace.value ||
        capturedStorm !== storm ||
        capturedStormTick !== tick ||
        !capturedSun.equals(sun) ||
        !capturedLight.equals(light) ||
        layers.some(
          (layer) =>
            layer.mesh.visible &&
            layer.capturedOffset.distanceToSquared(layer.offset) >
              (1 / 1024) ** 2,
        )
      ) {
        if (skyMode === "lit") bindUpperClouds(layers);
        bandUniforms.cloudRadiancePass.value = true;
        capture.render(group);
        radiance.useCapture(capture.target.texture);
        capturedSun.copy(sun);
        capturedLight.copy(light);
        capturedStorm = storm;
        capturedStormTick = tick;
        for (const layer of layers) layer.capturedOffset.copy(layer.offset);
        refresh = false;
      }
    }),
  );
}
