import { volumeFogLayoutGlsl } from "./weatherShaders";
import {
  BufferGeometry,
  Fog,
  HalfFloatType,
  LinearFilter,
  Mesh,
  MeshBasicMaterial,
  NoBlending,
  UnsignedByteType,
  ShaderMaterial,
  Vector2,
  WebGLRenderTarget,
  type AmbientLight,
  type Data3DTexture,
  type PerspectiveCamera,
  type WebGLRenderer,
} from "three";
import type { SunLight } from "three/addons/lights/SunLight.js";
import { globalFogUniforms } from "../globalFogUniforms";
import {
  cloudProjectionGlsl,
  cloudTransmissionGlsl,
} from "./cloudShadowShader";
import { cloudShadowUniforms } from "./outdoorAtmosphere";
import { volumeFogUniforms } from "./volumetricFogShader";
import { sharedNoiseVolume } from "../textureUtils";
import { engineStore } from "../state/engineStore";
import { gameEntityStore, selectSkyData } from "../state/gameEntityStore";
import { settingsStore } from "../state/settingsStore";
import { streamClock } from "../state/streamPlaybackStore";
import { acquireFullscreenTriangle } from "../engine/sharedGpuResources";
import { FramePriority } from "../engine/framePriority";
import type { EngineHost, GameEngine } from "../engine/gameEngine";

const fragmentShader = /* glsl */ `
  ${volumeFogLayoutGlsl}
  uniform sampler3D noiseTile;
  #if FOG_SUN_SHADOWS
    uniform sampler2DShadow sunDepth;
  #endif
  uniform mat4 shadowNearMatrix, shadowFarMatrix, cameraWorld, inverseProjection;
  uniform vec2 tileSize, cascadeEnds, windOffset;
  uniform float fogStart, fogEnd, distanceScale, densityVariation, shadowBias;
  uniform vec4 fogVolumeData[3];

  #if FOG_CLOUD_SHADOWS
  ${cloudProjectionGlsl}
  ${cloudTransmissionGlsl}
  uniform vec3 cloudMeanOpacity;
  #endif

  #if FOG_SUN_SHADOWS
  float lookupShadow(mat4 transform, vec3 p, float tile) {
    vec3 uvz = (transform * vec4(p, 1.0)).xyz;
    if (uvz.x < tile || uvz.x >= tile + 0.5 || uvz.y < 0.0 || uvz.y > 1.0 ||
        uvz.z < 0.0 || uvz.z > 1.0) return 1.0;
    return texture(sunDepth, vec3(uvz.xy, uvz.z + shadowBias));
  }
  float sunVisibility(vec3 p, float viewDepth) {
    if (viewDepth >= cascadeEnds.y) return 1.0;
    float fade = 0.1 * (cascadeEnds.y - cascadeEnds.x);
    if (viewDepth >= cascadeEnds.x) {
      float farLit = lookupShadow(shadowFarMatrix, p, 0.5);
      return mix(farLit, 1.0, smoothstep(cascadeEnds.y - fade, cascadeEnds.y, viewDepth));
    }
    float nearLit = lookupShadow(shadowNearMatrix, p, 0.0);
    float blend = smoothstep(0.9 * cascadeEnds.x, cascadeEnds.x, viewDepth);
    if (blend > 0.0) return mix(nearLit, lookupShadow(shadowFarMatrix, p, 0.5), blend);
    return nearLit;
  }
  // Refine just the changing side of a shadow edge. A partially occluded
  // interval then contributes continuously as the camera crosses a ridge.
  float edgeVisibility(vec3 ray, float viewZ, float a, float b, float left, float right) {
    float lit = 0.0, weight = 1.0;
    for (int j = 0; j < 3; j++) {
      float middle = (a + b) * 0.5;
      float sampleLit = sunVisibility(cameraWorld[3].xyz + ray * middle, viewZ * middle);
      weight *= 0.5;
      if (abs(left - sampleLit) < abs(right - sampleLit)) {
        lit += weight * (left + sampleLit) * 0.5;
        a = middle;
        left = sampleLit;
      } else {
        lit += weight * (sampleLit + right) * 0.5;
        b = middle;
        right = sampleLit;
      }
    }
    return lit + weight * (left + right) * 0.5;
  }
  #endif
  // Cumulative mission extinction along this ray. Integrating differences
  // catches thin bands even between samples and stops at opaque fog.
  float fogMass(float d, vec3 ray) {
    float dist = d / distanceScale;
    float ramp = clamp((dist - fogStart) / max(fogEnd - fogStart, 0.0001), 0.0, 1.0);
    float mass = ramp * (2.0 - ramp);
    float origin = cameraWorld[3].y;
    float dy = d * ray.y;
    for (int j = 0; j < 3; j++) {
      vec4 band = fogVolumeData[j];
      if (band.x <= 0.0) continue;
      if (abs(dy) < 0.001) {
        if (origin >= band.y && origin <= band.z) mass += dist * band.x;
      } else {
        float y = origin + dy;
        float overlap = max(0.0, min(max(origin, y), band.z) - max(min(origin, y), band.y));
        mass += dist * band.x * overlap / abs(dy);
      }
    }
    return min(1.0, mass);
  }
  // A 4×4 cell distributes sixteen sample depths among adjacent rays.
  // The pattern is fixed across frames, including camera cuts and seeks.
  float orderedPhase(vec2 pixel) {
    ivec2 xy = ivec2(pixel) % 4;
    ivec2 lo = xy & 1;
    ivec2 hi = xy >> 1;
    int rank = 4 * (2 * (lo.x ^ lo.y) + lo.y) + 2 * (hi.x ^ hi.y) + hi.y;
    return (float(rank) + 0.5) / 16.0;
  }
  void main() {
    // Use the original eight-slab coordinates in either layout so ray
    // reconstruction and the ordered sample phase have identical precision.
    vec2 atlasPixel = gl_FragCoord.xy + vec2(0.0, tileSize.y * float(volumeFogFirstSlab / 4));
    vec2 pixel = atlasPixel / tileSize;
    vec2 tile = floor(pixel);
    float slab = tile.x + tile.y * 4.0;
    vec4 view = inverseProjection * vec4(fract(pixel) * 2.0 - 1.0, 1.0, 1.0);
    vec3 viewRay = normalize(view.xyz);
    vec3 ray = mat3(cameraWorld) * viewRay;
    float phase = orderedPhase(mod(atlasPixel, tileSize));
    float start = fogSlabEnd(slab, fogEnd);
    float end = fogSlabEnd(slab + 1.0, fogEnd);
    const int steps = 6;
    float stride = (end - start) / float(steps);
    float mass = fogMass(start, ray);
    if (fogMass(end, ray) <= mass) {
      gl_FragColor = vec4(0.0);
      return;
    }
    vec4 sums = vec4(0.0);
    #if FOG_CLOUD_SHADOWS
      vec3 cloudStart = cloudProjection(cameraWorld[3].xyz + ray * start);
      vec3 cloudStep = (cloudProjection(cameraWorld[3].xyz + ray * end) - cloudStart) / (end - start);
      float forward = max(0.0, dot(ray, atmosphereSunDirection));
      float phaseGain = 0.12 + 0.88 * forward * forward * forward * forward;
    #endif
    float previousEnd = start;
    float previousLit = -1.0;
    for (int i = 0; i < steps; i++) {
      if (mass >= 1.0) break;
      float offset = fract(phase + (float(i) + slab) * 0.61803399) - 0.5;
      float a = previousEnd;
      float b = i == steps - 1 ? end : start + (float(i + 1) + offset) * stride;
      previousEnd = b;
      float nextMass = fogMass(b, ray);
      float weight = max(0.0, nextMass - mass);
      mass = nextMass;
      if (weight <= 0.0) {
        previousLit = -1.0;
        continue;
      }
      float blocked = 0.0;
      #if FOG_SUN_SHADOWS
        float left = previousLit;
        if (left < 0.0) left = sunVisibility(cameraWorld[3].xyz + ray * a, -viewRay.z * a);
        float right = sunVisibility(cameraWorld[3].xyz + ray * b, -viewRay.z * b);
        previousLit = right;
        float lit = 0.5 * (left + right);
        if (abs(left - right) > 0.08) lit = edgeVisibility(ray, -viewRay.z, a, b, left, right);
        blocked = 1.0 - lit;
      #endif
      vec3 p = cameraWorld[3].xyz + ray * (0.5 * (a + b));
      float shaft = 0.0;
      #if FOG_CLOUD_SHADOWS
        // Integrate cloud transmission in the same world space as shadows
        // on the terrain. Gaps in an otherwise covered sky light the mist.
        vec3 projected = cloudStart + cloudStep * (0.5 * (a + b) - start);
        if (blocked < 1.0) {
          vec3 coverage;
          float light = cloudTransmission(projected, coverage);
          vec3 average = 1.0 - coverage * cloudMeanOpacity;
          float opening = light - average.x * average.y * average.z;
          float direct = (1.0 - blocked) * cloudShadowStrength;
          shaft = direct * clamp(3.0 * opening, 0.0, 1.0) * phaseGain;
          blocked += direct * (1.0 - light);
        }
      #endif
      float noise = 0.5;
      if (densityVariation > 0.0) {
        vec3 coord = (p - vec3(windOffset.x, 0.0, windOffset.y)) * vec3(0.030, 0.070, 0.030);
        float coarse = texture(noiseTile, coord / 32.0).r;
        float fine = texture(noiseTile, coord * (2.13 / 32.0)).r;
        noise = smoothstep(0.27, 0.73, 0.72 * coarse + 0.28 * fine);
      }
      sums += vec4(blocked, noise, 1.0, shaft) * weight;
    }
    gl_FragColor = sums;
  }
`;

// Four bilinear taps give a 3×3 tent filter inside each depth slice.
// Neighboring fog rays share samples without blurring scene silhouettes.
const filterShader = /* glsl */ `
  ${volumeFogLayoutGlsl}
  uniform sampler2D rawField;
  uniform vec2 tileSize;
  void main() {
    vec2 pixel = gl_FragCoord.xy;
    vec2 origin = floor(pixel / tileSize) * tileSize;
    vec2 low = origin + 0.5;
    vec2 high = origin + tileSize - 0.5;
    vec2 invAtlas = 1.0 / (tileSize * fogTileGrid());
    vec4 sum = vec4(0.0);
    for (int y = 0; y < 2; y++) {
      for (int x = 0; x < 2; x++) {
        vec2 p = clamp(pixel + vec2(x, y) - 0.5, low, high);
        sum += texture2D(rawField, p * invAtlas);
      }
    }
    gl_FragColor = sum * 0.25;
  }
`;

/** The first opaque draw runs after Three has rendered this camera's sun
 * cascades. Generating the field here keeps fast camera cuts in sync. */
export function installVolumetricFog(
  engine: GameEngine,
  { scene, renderer }: Pick<EngineHost, "scene" | "renderer">,
  sun: SunLight,
  skyFill: AmbientLight,
) {
  const tileLimit = Math.min(
    640,
    Math.floor(renderer.capabilities.maxTextureSize / 4),
  );
  const target = new WebGLRenderTarget(1, 1, {
    type: renderer.extensions.has("EXT_color_buffer_float")
      ? HalfFloatType
      : UnsignedByteType,
    minFilter: LinearFilter,
    magFilter: LinearFilter,
    depthBuffer: false,
  });
  const filtered = target.clone();
  const uniforms = {
    ...cloudShadowUniforms,
    noiseTile: { value: null as Data3DTexture | null },
    sunDepth: { value: sun.shadow.map?.depthTexture ?? null },
    shadowNearMatrix: { value: sun.shadow.getMatrix(0) },
    shadowFarMatrix: { value: sun.shadow.getMatrix(1) },
    cameraWorld: { value: engine.cameras.perspective.matrixWorld },
    inverseProjection: {
      value: engine.cameras.perspective.projectionMatrixInverse,
    },
    tileSize: volumeFogUniforms.volumeFogTileSize,
    volumeFogFirstSlab: volumeFogUniforms.volumeFogFirstSlab,
    cascadeEnds: { value: new Vector2() },
    windOffset: { value: new Vector2() },
    fogStart: { value: 0 },
    fogEnd: volumeFogUniforms.volumeFogFar,
    distanceScale: globalFogUniforms.fogDistanceScale,
    fogVolumeData: globalFogUniforms.fogVolumeData,
    densityVariation: volumeFogUniforms.volumeFogVariation,
    shadowBias: { value: 0 },
  };
  const material = new ShaderMaterial({
    defines: { FOG_SUN_SHADOWS: 0, FOG_CLOUD_SHADOWS: 0 },
    uniforms,
    fragmentShader,
    vertexShader: "void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }",
    depthTest: false,
    depthWrite: false,
    blending: NoBlending,
  });
  const triangle = acquireFullscreenTriangle(engine);
  const filterMaterial = new ShaderMaterial({
    uniforms: {
      rawField: { value: target.texture },
      tileSize: uniforms.tileSize,
      volumeFogFirstSlab: uniforms.volumeFogFirstSlab,
    },
    fragmentShader: filterShader,
    vertexShader: material.vertexShader,
    depthTest: false,
    depthWrite: false,
    blending: NoBlending,
  });
  const pass = new Mesh(triangle.geometry, material);
  pass.frustumCulled = false;
  const trigger = new Mesh(
    new BufferGeometry(),
    new MeshBasicMaterial({ colorWrite: false, depthWrite: false }),
  );
  trigger.geometry.setDrawRange(0, 0);
  trigger.name = "Volumetric fog";
  trigger.frustumCulled = false;
  trigger.renderOrder = -Infinity;
  scene.add(trigger);
  const screen = new Vector2();
  const wind = new Vector2();
  const stopFrame = engine.scheduler.add(
    FramePriority.PostCamera,
    ({ delta }) => {
      const settings = settingsStore.getState();
      if (!settings.animationEnabled) return;
      const sky = selectSkyData(gameEntityStore.getState());
      const velocity = sky?.weather?.renderWind ?? sky?.windVelocity;
      wind.set(velocity?.y ?? 0, velocity?.x ?? 0);
      const offset = uniforms.windOffset.value;
      if (engineStore.getState().playback.recording) {
        offset.copy(wind).multiplyScalar(streamClock.worldTime);
      } else {
        offset.addScaledVector(wind, delta);
        if (
          volumeFogUniforms.volumeFogActive.value &&
          settings.fogVariation &&
          wind.lengthSq()
        )
          engine.invalidate();
      }
    },
  );
  trigger.onBeforeRender = (renderer: WebGLRenderer, _, camera) => {
    volumeFogUniforms.volumeFogActive.value = false;
    const perspective = camera as PerspectiveCamera;
    const fog = scene.fog;
    const settings = settingsStore.getState();
    if (
      !perspective.isPerspectiveCamera ||
      !(fog instanceof Fog) ||
      !globalFogUniforms.fogEnabled.value ||
      sun.intensity <= 0 ||
      sun.position.y <= 0 ||
      renderer.getRenderTarget()
    )
      return;
    const depth =
      settings.fogShadowStrength > 0 &&
      sun.castShadow &&
      renderer.shadowMap.enabled
        ? sun.shadow.map?.depthTexture
        : null;
    const hasShadows = !!depth?.compareFunction;
    const hasCloudShadows =
      settings.fogShadowStrength > 0 &&
      uniforms.cloudShadowStrength.value > 0 &&
      uniforms.cloudShadowLayers.value.some(
        (layer, i) =>
          layer.w > 0 && uniforms.cloudMeanOpacity.value.getComponent(i) > 0,
      );
    if (!hasShadows && !hasCloudShadows && !settings.fogVariation) return;
    renderer.getDrawingBufferSize(screen);
    if (!screen.x || !screen.y) return;
    const scale = Math.min(0.5, tileLimit / Math.max(screen.x, screen.y));
    const tileSize = uniforms.tileSize.value.set(
      Math.max(1, Math.ceil(screen.x * scale)),
      Math.max(1, Math.ceil(screen.y * scale)),
    );
    // Slab four ends at (4/8)² of the far distance. Only distance haze
    // has a guaranteed clear foreground independent of camera height.
    const bands = uniforms.fogVolumeData.value;
    const distanceScale = uniforms.distanceScale.value;
    const omitNearRow =
      distanceScale > 0 &&
      Math.fround((fog.far * 0.25) / distanceScale) < Math.fround(fog.near) &&
      bands[0] <= 0 &&
      bands[4] <= 0 &&
      bands[8] <= 0;
    uniforms.volumeFogFirstSlab.value = omitNearRow ? 4 : 0;
    target.setSize(tileSize.x * 4, tileSize.y * (omitNearRow ? 1 : 2));
    filtered.setSize(target.width, target.height);
    volumeFogUniforms.volumeFogInvScreen.value.set(1 / screen.x, 1 / screen.y);
    volumeFogUniforms.volumeFogVariation.value = settings.fogVariation;
    volumeFogUniforms.volumeFogShadowStrength.value =
      settings.fogShadowStrength;
    uniforms.noiseTile.value = settings.fogVariation
      ? sharedNoiseVolume(engine.sceneAssets)
      : null;
    volumeFogUniforms.volumeCanThin.value = settings.access.canDisableFog;
    volumeFogUniforms.volumeFogFar.value = fog.far;
    uniforms.fogStart.value = fog.near;
    uniforms.cameraWorld.value = camera.matrixWorld;
    uniforms.inverseProjection.value = camera.projectionMatrixInverse;
    uniforms.sunDepth.value = depth ?? null;
    if (
      material.defines.FOG_SUN_SHADOWS !== Number(hasShadows) ||
      material.defines.FOG_CLOUD_SHADOWS !== Number(hasCloudShadows)
    ) {
      material.defines.FOG_SUN_SHADOWS = Number(hasShadows);
      material.defines.FOG_CLOUD_SHADOWS = Number(hasCloudShadows);
      material.needsUpdate = true;
    }
    uniforms.shadowBias.value = sun.shadow.bias;
    const near = perspective.near;
    const far = Math.min(perspective.far, sun.shadow.camera.far);
    // Three's two cascades split halfway between uniform and logarithmic spacing.
    uniforms.cascadeEnds.value.set(
      (0.5 * (near + far) + Math.sqrt(near * far)) / 2,
      far,
    );
    const share = volumeFogUniforms.volumeSunShare.value;
    for (const key of ["r", "g", "b"] as const) {
      const direct = sun.color[key] * sun.intensity;
      share[key] =
        direct / (direct + skyFill.color[key] * skyFill.intensity + 0.12);
    }
    renderer.setRenderTarget(target);
    try {
      pass.material = material;
      renderer.render(pass, camera);
      renderer.setRenderTarget(filtered);
      pass.material = filterMaterial;
      renderer.render(pass, camera);
    } finally {
      renderer.setRenderTarget(null);
    }
    volumeFogUniforms.volumeFogAtlas.value = filtered.texture;
    volumeFogUniforms.volumeFogActive.value = true;
  };
  return () => {
    stopFrame();
    scene.remove(trigger);
    trigger.geometry.dispose();
    trigger.material.dispose();
    triangle.release();
    material.dispose();
    if (volumeFogUniforms.volumeFogAtlas.value === filtered.texture) {
      volumeFogUniforms.volumeFogActive.value = false;
      volumeFogUniforms.volumeFogAtlas.value = null;
    }
    filterMaterial.dispose();
    filtered.dispose();
    target.dispose();
  };
}
