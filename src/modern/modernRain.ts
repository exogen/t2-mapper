import {
  Color,
  Float32BufferAttribute,
  FramebufferTexture,
  GLSL3,
  Group,
  InstancedBufferGeometry,
  LinearFilter,
  MathUtils,
  Mesh,
  ShaderMaterial,
  UniformsLib,
  UniformsUtils,
  Vector2,
  Vector3,
  Vector4,
  type WebGLRenderer,
} from "three";
import {
  roundZoneViewport,
  type DIFVisibilityRect,
} from "../dif/difVisibility";
import { getWaterTime, WATER_WAVE_FREQUENCY } from "../collision/waterLevel";
import type { GameEngine } from "../engine/gameEngine";
import type { InteriorTerrainEmitter } from "./interiorTerrainEmitters";
import { getDirectFixtureSources } from "./terrainFixtureLightmap";
import { sunHazeUniforms, waterLightUniforms } from "./outdoorAtmosphere";
import {
  glslRainExposure,
  type RainExposureUniforms,
} from "./rainSurfaceShader";

import { MAX_MODERN_RAIN_RADIUS } from "../weather/data";
import type { WeatherColor } from "../weather/types";

const MAX_RAIN_LIGHTS = 12;
const FIXTURE_REFRESH_DISTANCE = 2;
const FIXTURE_RANGE_SCALE = 0.8;
const RAIN_BANDS = 3;
const RAIN_LAYERS_PER_BAND = 5;
const NEAR_RAIN_RADIUS = MAX_MODERN_RAIN_RADIUS / 2 ** (RAIN_BANDS - 1);
const RAIN_CELL_SIZE = 4.8;
const RAIN_HEIGHT = 56;
const GUST_AMPLITUDE = 4.5;
const CURL_AMPLITUDE = 0.75;
// Retail advances by the authored velocity once per draw. Anchor the visual
// match at 30 fps so faster displays don't accelerate the storm.
const STOCK_RAIN_REFERENCE_FPS = 30;
const RAIN_SUN_GAIN = 1.1;
const RAIN_SUN_FILL_GAIN = 1.21;
const RAIN_FORWARD_SUN_GAIN = 0.9 * 0.875;
const REFRACTION_CAPTURE_TILE = 64;
const IMPACT_CELL_SIZE = 1.6;
const MAX_IMPACT_RADIUS = 22.8;
const FLAT_SPLAT_THRESHOLD = 0.62;

export interface ModernRainFrame {
  /** Three world axes, with Y up. */
  position: Vector3;
  /** Replay/mission time in seconds, independent of render frame rate. */
  time: number;
  /** Art-normalized density. One represents the stock rain preset. */
  intensity: number;
  /** Impact rate relative to the stock preset, including the fall speed. */
  impactIntensity: number;
  maxRadius: number;
  minVelocity: number;
  maxVelocity: number;
  sizeX: number;
  sizeY: number;
  /** Horizontal travel per unit fallen, in Three.js world axes. */
  wind: Vector3;
  colors: WeatherColor[];
  gustStrength: number;
  clip: DIFVisibilityRect;
}

function quadGeometry() {
  const geometry = new InstancedBufferGeometry();
  geometry.setAttribute(
    "position",
    new Float32BufferAttribute(
      [-0.5, 0, 0, 0.5, 0, 0, -0.5, 1, 0, 0.5, 1, 0],
      3,
    ),
  );
  geometry.setAttribute(
    "uv",
    new Float32BufferAttribute([0, 0, 1, 0, 0, 1, 1, 1], 2),
  );
  geometry.setIndex([0, 1, 2, 1, 3, 2]);
  geometry.instanceCount = 0;
  return geometry;
}

const rainVertexPars = /* glsl */ `
uniform vec3 modernRainEye;
uniform vec2 modernRainViewport;
uniform vec4 modernRainPortalNdc;
uniform float modernRainTime, modernRainDensity, modernRainRadius;
uniform vec3 modernRainSunColor, modernRainSunDirection;
uniform vec4 modernRainPalette[3];
uniform int modernRainColorCount;
out vec2 vRainUv;
out float vRainAlpha;
out vec3 vRainColor;

float rainHash(vec3 v) {
  v = fract(v * 0.1031);
  v += dot(v, v.yzx + 33.33);
  return fract((v.x + v.y) * v.z);
}

vec3 rainRadiance(float backlit, float variation, vec3 tint) {
  vec3 sky = mix(vec3(0.39, 0.48, 0.59), tint, 0.62);
  return sky * mix(0.48, 1.25, variation) + modernRainSunColor * (${RAIN_SUN_GAIN} * 0.27 * backlit);
}

vec4 rainTint(vec3 seed) {
  return modernRainPalette[int(rainHash(seed + 39.2) * float(modernRainColorCount))];
}

vec3 rainHalfVector(vec3 lightDirection, vec3 eyeRay) {
  vec3 halfVector = lightDirection - eyeRay;
  return halfVector / max(length(halfVector), 0.001);
}

vec2 rainCell(vec2 center, int columns, float spacing, int index) {
  ivec2 offset = ivec2(index % columns, index / columns) - ivec2(columns / 2);
  return floor(center / spacing) + vec2(offset);
}

// Test the swept segment against the clip planes before sampling lighting.
// Pad by its world-space radius, including the possible change in clip W.
bool outsideRainView(vec4 headClip, vec4 tailClip, float radius) {
  vec2 padding = radius * (
    abs(projectionMatrix[0].xy) + abs(projectionMatrix[1].xy)
    + abs(projectionMatrix[2].xy) + abs(projectionMatrix[2].w));
  vec2 low = modernRainPortalNdc.xy;
  vec2 high = modernRainPortalNdc.zw;
  return any(greaterThan(min(headClip.xy - high * headClip.w, tailClip.xy - high * tailClip.w), padding))
    || any(lessThan(max(headClip.xy - low * headClip.w, tailClip.xy - low * tailClip.w), -padding));
}

void hideRain() {
  vRainUv = uv;
  vRainAlpha = 0.0;
  vRainColor = vec3(0.0);
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
}
`;

const rainSunShadow = /* glsl */ `
#if defined(USE_SHADOWMAP) && defined(SHADOWMAP_TYPE_PCF)
  #if NUM_SUN_LIGHT_SHADOWS > 0
    uniform highp sampler2DShadow sunShadowMap[NUM_SUN_LIGHT_SHADOWS];
    uniform mat4 sunShadowMatrix[NUM_SUN_LIGHT_SHADOWS * 2];
    uniform vec4 sunShadowCascade[NUM_SUN_LIGHT_SHADOWS * 2];
  #elif NUM_DIR_LIGHT_SHADOWS > 0
    uniform highp sampler2DShadow directionalShadowMap[NUM_DIR_LIGHT_SHADOWS];
    uniform mat4 directionalShadowMatrix[NUM_DIR_LIGHT_SHADOWS];
  #endif

  float rainShadowSample(highp sampler2DShadow depthMap, mat4 transform, vec3 world, vec2 tile) {
    vec3 uvz = (transform * vec4(world, 1.0)).xyz;
    if (uvz.x < tile.x || uvz.x >= tile.y || any(lessThan(uvz.yz, vec2(0.0))) ||
        any(greaterThan(uvz.yz, vec2(1.0)))) return 1.0;
    return texture(depthMap, uvz);
  }
#endif

float rainSunVisibility(vec3 world, float viewDepth) {
  if (modernRainSunDirection.y <= 0.0 || !any(greaterThan(modernRainSunColor, vec3(0.0)))) return 0.0;
  #if defined(USE_SHADOWMAP) && defined(SHADOWMAP_TYPE_PCF)
    #if NUM_SUN_LIGHT_SHADOWS > 0
      vec4 nearCascade = sunShadowCascade[0];
      if (viewDepth < nearCascade.z)
        return rainShadowSample(sunShadowMap[0], sunShadowMatrix[0], world, vec2(0.0, 0.5));
      if (viewDepth < sunShadowCascade[1].y) {
        float farLight = rainShadowSample(sunShadowMap[0], sunShadowMatrix[1], world, vec2(0.5, 1.0));
        if (viewDepth >= nearCascade.y) return farLight;
        float nearLight = rainShadowSample(sunShadowMap[0], sunShadowMatrix[0], world, vec2(0.0, 0.5));
        return mix(nearLight, farLight, smoothstep(nearCascade.z, nearCascade.y, viewDepth));
      }
    #elif NUM_DIR_LIGHT_SHADOWS > 0
      return rainShadowSample(directionalShadowMap[0], directionalShadowMatrix[0], world, vec2(0.0, 1.0));
    #endif
  #endif
  // Without a sun shadow map, reuse the local rain shelter map to check
  // for hills along the sunlight ray. Off-map samples contribute no shelter.
  if (rainExposureEnabled < 0.5) return 1.0;
  float visibility = 1.0;
  for (int i = 0; i < 8; ++i) {
    float stepIndex = float(i + 1);
    vec3 point = world + modernRainSunDirection * (stepIndex * (stepIndex + 1.0));
    visibility = min(visibility, smoothstep(-0.35, 0.6, point.y - rainExposureHeight(point.xz)));
    if (visibility <= 0.0) break;
  }
  return visibility;
}
`;

const rainFixtureLighting = /* glsl */ `
uniform int rainLampCount;
// The centre's W component stores the inverse squared reach.
uniform vec4 rainLampCenterRange[${MAX_RAIN_LIGHTS}], rainLampAxisExtent[${MAX_RAIN_LIGHTS}];
uniform vec3 rainLampNormal[${MAX_RAIN_LIGHTS}], rainLampColor[${MAX_RAIN_LIGHTS}];

// Use the brightest nearby fixture, with distance measured from its strip.
vec3 rainFixtureLight(vec3 world, float verticalScale, out vec3 lightDirection) {
  vec3 radiance = vec3(0.0);
  lightDirection = vec3(0.0);
  float strongest = 0.0;
  for (int i = 0; i < rainLampCount; i++) {
    vec3 fromLamp = world - rainLampCenterRange[i].xyz;
    vec4 strip = rainLampAxisExtent[i];
    fromLamp -= strip.xyz * clamp(dot(fromLamp, strip.xyz), -strip.w, strip.w);
    float d2 = dot(fromLamp, fromLamp);
    // Compress the falloff above and below the strip. The reflection still
    // uses the actual direction from the fixture to the drop.
    float falloffD2 = d2 + (verticalScale * verticalScale - 1.0) * fromLamp.y * fromLamp.y;
    float fade = 1.0 - falloffD2 * rainLampCenterRange[i].w;
    float facing = dot(fromLamp, rainLampNormal[i]);
    if (fade <= 0.0 || facing <= 0.0) continue;
    float inverseDistance = inversesqrt(max(d2, 0.0001));
    facing = min(2.0 * facing * inverseDistance, 1.0);
    vec3 light = rainLampColor[i] * facing * fade * fade / (1.0 + falloffD2 * 0.075);
    float strength = max(max(light.r, light.g), light.b);
    if (strength > strongest) {
      strongest = strength;
      lightDirection = -fromLamp * inverseDistance;
      radiance = light;
    }
  }
  return radiance;
}
`;

const streakVertex = /* glsl */ `
uniform int modernRainColumns;
uniform vec2 modernRainSpeed, modernRainWind, modernRainSize;
uniform float modernRainGust;
out vec2 vRainScreenSide;
// Travel and midpoint bend in drop radii, followed by shape seed and detail.
flat out vec4 vRainSweep;
flat out float vRainRefractionPixels;
flat out vec2 vRainSunAlignment;
flat out float vRainSunVisibility;
flat out vec3 vRainSunHalf, vRainLampHalf, vRainLampLight;
${glslRainExposure}
${rainVertexPars}
${rainSunShadow}
${rainFixtureLighting}

// Two continuous lateral displacements give the falling drop a changing
// velocity. Evaluate this same path at three instants during the shutter.
vec2 fallingXZ(vec2 origin, float height, float time, float eddy) {
  vec2 baseline = origin - height * modernRainWind;
  if (modernRainGust == 0.0) return baseline;
  vec2 phase = vec2(dot(origin, vec2(0.078, -0.042)), dot(origin, vec2(0.049, 0.064)));
  // Longer vertical wavelengths also ease direction changes as a fast drop falls.
  vec2 gust = sin(phase + height * vec2(0.112, 0.090) + time * vec2(0.62, -0.78));
  vec2 curl = sin(phase.yx + eddy + height * vec2(0.235, -0.191) + time * vec2(1.14, 0.82));
  return baseline + modernRainGust * (${GUST_AMPLITUDE} * gust + ${CURL_AMPLITUDE} * curl);
}

void main() {
  vRainScreenSide = vec2(1.0, 0.0);
  vRainSweep = vec4(0.0);
  vRainRefractionPixels = 0.0;
  vRainSunAlignment = vec2(0.0);
  vRainSunVisibility = 0.0;
  vRainSunHalf = vRainLampHalf = vRainLampLight = vec3(0.0);
  int count = modernRainColumns * modernRainColumns;
  // Overlapping world-space grids double their spacing, reach and height at
  // each step. Drops keep their physical size and speed at every distance.
  int grid = gl_InstanceID / count;
  int band = grid % ${RAIN_BANDS};
  int layer = grid / ${RAIN_BANDS};
  float scale = float(1 << band);
  float spacing = ${RAIN_CELL_SIZE} * scale;
  float bandHeight = ${RAIN_HEIGHT}.0 * scale;
  float bandRadius = min(modernRainRadius, ${NEAR_RAIN_RADIUS}.0 * scale);
  float coverage = clamp(modernRainDensity * ${RAIN_LAYERS_PER_BAND}.0 - float(layer), 0.0, 1.0);
  vec2 upwindEye = modernRainEye.xz + modernRainEye.y * modernRainWind;
  vec2 cell = rainCell(upwindEye, modernRainColumns, spacing, gl_InstanceID % count);
  vec3 seed = vec3(cell, float(layer + 16 * band) + 7.4);
  // Thin the last layer for drizzle, so individual drops keep their brightness.
  float densityFade = 1.0;
  if (coverage < 1.0) {
    float rank = rainHash(seed + 56.9);
    densityFade = smoothstep(rank, rank + 0.12, coverage * 1.12);
    if (densityFade <= 0.0) {
      hideRain();
      return;
    }
  }
  float size = rainHash(seed);
  float speed = mix(modernRainSpeed.x, modernRainSpeed.y, size);
  float phase = rainHash(seed + 16.7) * bandHeight - modernRainTime * speed;
  // Pick the closest periodic copy. At the wrap plane the streak has already
  // faded, while the same cell remains stable under horizontal camera panning.
  float cycle = phase - modernRainEye.y + 0.5 * bandHeight;
  float altitude = mod(cycle, bandHeight) - 0.5 * bandHeight;
  float height = modernRainEye.y + altitude;
  // The fixed slanted lattice preserves a drop's world trajectory while the
  // eye moves. Its horizontal position wraps only with the faded Y endpoint.
  float passage = floor(cycle / bandHeight);
  vec3 dropSeed = seed + vec3(0.0, 0.0, passage * 1.73);
  vec2 center = (cell + vec2(rainHash(dropSeed + 9.6), rainHash(dropSeed + 29.8))) * spacing;
  float shapeSeed = rainHash(dropSeed + 52.1);
  float eddy = shapeSeed * 6.283185;
  vec2 xz = fallingXZ(center, height, modernRainTime, eddy);
  vec3 head = vec3(xz.x, height, xz.y);
  vec3 viewHead = (viewMatrix * vec4(head, 1.0)).xyz;
  float radius = modernRainSize.x * mix(0.17, 0.29, size);
  // The near fade uses the nearer end minus padding. A head already in
  // the clear zone cannot contribute, for any wind, shutter or camera pitch.
  const float clearDepth = 1.0;
  if (-viewHead.z <= clearDepth) {
    hideRain();
    return;
  }
  vec3 eyeRay = head - modernRainEye;
  float distanceToEye = length(eyeRay);
  float distant = smoothstep(${NEAR_RAIN_RADIUS}.0, ${NEAR_RAIN_RADIUS * 2}.0, distanceToEye);
  float fadeStart = bandRadius * mix(0.68, 0.72, distant);
  float fade = (1.0 - smoothstep(fadeStart, bandRadius, distanceToEye))
             * (1.0 - smoothstep(0.375 * bandHeight, 0.5 * bandHeight, abs(altitude)));
  if (fade <= 0.0) {
    hideRain();
    return;
  }

  // An instantaneous drop is circular. Its authored length sets exposure
  // duration; all of the elongated silhouette comes from past positions.
  float shutter = clamp(modernRainSize.y * mix(0.038, 0.050, size), 0.0, 0.038);
  float trail = speed * shutter;
  vec2 pastXZ = fallingXZ(center, height + trail, modernRainTime - shutter, eddy);
  vec2 midXZ = fallingXZ(center, height + 0.5 * trail, modernRainTime - 0.5 * shutter, eddy);
  vec3 tail = vec3(pastXZ.x, height + trail, pastXZ.y);
  vec3 viewTail = (viewMatrix * vec4(tail, 1.0)).xyz;
  float pixelSize = max(0.001, -viewHead.z) * 2.0 / (modernRainViewport.y * projectionMatrix[1][1]);
  float drawRadius = max(radius, pixelSize * 0.80);
  vec2 midOffset = midXZ - 0.5 * (pastXZ + xz);
  // Fade the whole swept quad together, including its caps and lateral bend.
  // Either end can approach the near plane first when looking up or down.
  float tailDepth = -viewTail.z;
  float streakPadding = 1.42 * drawRadius + length(midOffset);
  float nearestDepth = min(-viewHead.z, tailDepth) - streakPadding;
  // Restore full streak opacity one metre beyond the clear zone.
  fade *= smoothstep(clearDepth, clearDepth + 1.0, nearestDepth);
  if (fade <= 0.0) {
    hideRain();
    return;
  }
  vec4 headClip = projectionMatrix * vec4(viewHead, 1.0);
  vec4 tailClip = projectionMatrix * vec4(viewTail, 1.0);
  if (outsideRainView(headClip, tailClip, streakPadding)) {
    hideRain();
    return;
  }
  float hitHeight = rainExposureHeight(head.xz);
  if (tail.y <= hitHeight) {
    hideRain();
    return;
  }
  float cut = clamp((hitHeight - head.y) / max(trail, 0.0001), 0.0, 1.0);
  vec3 ray = eyeRay / distanceToEye;
  vec3 side = cross(head - tail, ray);
  float projectedTravel = length(side);
  side = projectedTravel > 0.00001 ? side / projectedTravel
    : normalize(cross(abs(ray.y) > 0.9 ? vec3(0, 0, 1) : vec3(0, 1, 0), ray));
  vec3 along = cross(side, ray);
  float travel = projectedTravel / drawRadius;
  float bend = dot(midOffset, side.xz) / drawRadius;
  vRainRefractionPixels = min(1.8 * radius / pixelSize, 0.008 * modernRainViewport.y);
  float detail = smoothstep(1.25, 4.0, vRainRefractionPixels) * smoothstep(1.5, 4.5, travel);
  vRainSweep = vec4(travel, bend, shapeSeed, detail);

  float t = position.y;
  float shutterPosition = mix(cut, 1.0, t);
  float cap = mix(cut > 0.0 ? 0.0 : -1.0, 1.0, t);
  float crossSection = 2.0 * position.x * (1.0 + abs(bend));
  vec3 viewOffset = mat3(viewMatrix) * (drawRadius * (cap * along + crossSection * side));
  gl_Position = mix(headClip, tailClip, shutterPosition) + projectionMatrix * vec4(viewOffset, 0.0);
  vec3 viewSide = mat3(viewMatrix) * side;
  vec2 screenSide = viewSide.xy * -viewHead.z + viewHead.xy * viewSide.z;
  vRainScreenSide = screenSide / max(length(screenSide), 0.0001);
  vRainUv = vec2(crossSection, travel * shutterPosition + cap);
  vec4 tint = rainTint(dropSeed);
  // Subpixel streaks already lose contrast as their projected width shrinks.
  float widthCoverage = radius / drawRadius;
  widthCoverage *= 1.0 + 0.18 * distant * (1.0 - widthCoverage);
  vRainAlpha = densityFade * fade * widthCoverage * tint.a;
  // Leave foreground drops transparent and build up backlighting deeper in the rain.
  float sunDistanceWeight = smoothstep(6.0, 24.0, distanceToEye);
  float sunFacing = dot(ray, modernRainSunDirection);
  float middle = 0.5 * (1.0 + cut);
  vRainSunVisibility = rainSunVisibility(mix(head, tail, middle), mix(-viewHead.z, tailDepth, middle));
  float backlit = pow(max(0.0, sunFacing), 4.0) * sunDistanceWeight * vRainSunVisibility * ${RAIN_FORWARD_SUN_GAIN};
  // The seed stays fixed as the drop falls, so the fill varies without flicker.
  float sunFill = ${RAIN_SUN_FILL_GAIN} * 0.055 * mix(0.90, 1.10, shapeSeed);
  vRainColor = rainRadiance(backlit, 0.72, tint.rgb) + sunFill * modernRainSunColor;

  mat3 intoDrop = transpose(mat3(side, along, -ray));
  vRainSunHalf = intoDrop * rainHalfVector(modernRainSunDirection, ray);
  // Light can reach the eye through the drop from the sun or from wet
  // ground in its reflection direction. Allow for uneven terrain slopes.
  vec3 reflectedSun = reflect(modernRainSunDirection, vec3(0.0, 1.0, 0.0));
  vRainSunAlignment = smoothstep(vec2(0.80, 0.58), vec2(0.99, 0.95),
    vec2(sunFacing, dot(ray, reflectedSun))) * (sunDistanceWeight * mix(0.22, 1.0, size * size));
  vec3 lampDirection;
  vRainLampLight = rainFixtureLight(head, 1.25, lampDirection);
  if (any(greaterThan(vRainLampLight, vec3(0.0)))) {
    vRainLampHalf = intoDrop * rainHalfVector(lampDirection, ray);
  }
}
`;

const rainFragmentPars = /* glsl */ `
uniform vec4 modernRainPortal;
in vec2 vRainUv;
in float vRainAlpha;
in vec3 vRainColor;
layout(location = 0) out vec4 rainColor;

float brightness(vec3 color) {
  return 0.7 * max(max(color.r, color.g), color.b) + 0.3 * dot(color, vec3(0.2126, 0.7152, 0.0722));
}

bool outsideRainPortal() {
  return any(lessThan(gl_FragCoord.xy, modernRainPortal.xy))
      || any(greaterThanEqual(gl_FragCoord.xy, modernRainPortal.zw));
}
`;

const streakFragment = /* glsl */ `
${rainFragmentPars}
uniform sampler2D rainSceneColor;
uniform bool rainSceneReady;
uniform vec2 rainSceneOrigin;
in vec2 vRainScreenSide;
flat in vec4 vRainSweep;
flat in float vRainRefractionPixels;
flat in vec2 vRainSunAlignment;
flat in float vRainSunVisibility;
flat in vec3 vRainSunHalf, vRainLampHalf, vRainLampLight;
uniform vec3 modernRainSunColor;

// By Snell's law a sphere deflects a ray by twice the difference between
// the incident and refracted angles. Expand the double angle without trig.
vec2 sphereOffset(vec3 n) {
  const float airToWater = 1.0 / 1.333;
  float sinSquared = dot(n.xy, n.xy);
  float cosRefracted = sqrt(1.0 - airToWater * airToWater * sinSquared);
  return -2.0 * n.xy * (cosRefracted - airToWater * n.z)
    * (n.z * cosRefracted + airToWater * sinSquared);
}

vec3 dropNormal(float x, float y) {
  return vec3(x, y, sqrt(max(0.0, 1.0 - x*x - y*y)));
}

// The normal that best reflects this light toward the eye during the part
// of the shutter seen by this pixel. A narrow highlight can fall between taps.
float shutterGlint(vec3 halfVector, float x, float chord, vec2 yRange, float gloss, float pixelVariance) {
  float idealY = chord * halfVector.y / max(0.0001, length(halfVector.yz));
  vec3 n = dropNormal(x, clamp(idealY, yRange.x, yRange.y));
  // Filter a highlight narrower than one pixel so distant streaks stay continuous.
  float filterWeight = 1.0 / (1.0 + gloss * pixelVariance);
  return sqrt(filterWeight) * pow(clamp(dot(n, halfVector), 0.0, 1.0), gloss * filterWeight);
}

void main() {
  float travel = max(0.0001, vRainSweep.x);
  float y = vRainUv.y;
  float age = clamp(y / travel, 0.0, 1.0);
  float midTrail = 4.0 * age * (1.0 - age);
  // Keep the rounded head sized to the drop. When it resolves on screen,
  // let the older exposure narrow into a slightly uneven, softer trail.
  float detail = vRainSweep.w;
  float head = 1.0 - smoothstep(0.45, mix(2.6, 4.1, vRainSweep.z), y);
  float headDetail = head * detail;
  float trailDetail = (1.0 - head) * detail;
  float taper = trailDetail * mix(0.03, 0.07, vRainSweep.z) * (0.72 + 0.28 * midTrail);
  float x = (vRainUv.x - midTrail * vRainSweep.y) / (1.0 - taper);
  float pixelWidth = fwidth(x);
  float pixelVariance = pixelWidth * pixelWidth / 12.0;
  float rimDistance = length(vec2(x, y - clamp(y, 0.0, travel)));
  float rimFeather = clamp(fwidth(rimDistance), 0.08, 0.24);
  if (outsideRainPortal() || abs(x) >= 1.0) discard;
  // Find the part of the shutter interval during which this pixel saw water.
  float chord = sqrt(1.0 - x * x);
  float first = max(0.0, y - chord);
  float last = min(travel, y + chord);
  float interval = last - first;
  if (interval <= 0.0) discard;
  float residence = interval / travel;
  float edge = 1.0 - smoothstep(1.0 - rimFeather, 1.0, rimDistance);
  // Short, head-on sweeps stay round. Longer streaks taper in opacity
  // only over the oldest quarter of their exposure.
  float tailFade = smoothstep(0.5, 2.5, travel) * smoothstep(0.75, 1.0, age);
  float exposure = 1.0 - trailDetail * (0.025 + 0.05 * midTrail);
  float coverage = vRainAlpha * edge * (1.0 - tailFade) * exposure;
  float shutterWeight = pow(residence, 0.54);
  if (coverage < 0.002) discard; // A brief lamp glint can outshine the streak body.
  // Sample the body across the shutter. Resolve narrow bright features
  // separately so a thin lamp can remain visible in a moving drop.
  vec2 samples = y - mix(vec2(first), vec2(last), vec2(0.10, 0.90));
  vec3 n0 = dropNormal(x, samples.x), n1 = dropNormal(x, samples.y);
  vec3 sky = linearToOutputTexel(vec4(vRainColor, 1.0)).rgb;
  vec3 body = sky;
  float catchLight = 0.0;
  float sunTransmission = vRainSunAlignment.x * vRainSunVisibility * ${RAIN_FORWARD_SUN_GAIN};
  if (rainSceneReady) {
    vec2 size = vec2(textureSize(rainSceneColor, 0));
    vec2 uv = (gl_FragCoord.xy - rainSceneOrigin) / size;
    mat2 axes = mat2(vRainScreenSide, vec2(-vRainScreenSide.y, vRainScreenSide.x));
    // Favor the newest refraction at the tip. Averaging the two samples
    // along the trail cancels opposite offsets in the direction of motion.
    vec2 offset = mix(sphereOffset(n0), sphereOffset(n1), 0.5 - 0.15 * headDetail);
    offset.y *= 0.20 + 0.04 * headDetail;
    vec2 shift = (axes * offset) * vRainRefractionPixels / size;
    vec2 border = min(gl_FragCoord.xy - modernRainPortal.xy, modernRainPortal.zw - gl_FragCoord.xy) / size;
    shift = clamp(shift, -border, border);
    vec3 background = texture(rainSceneColor, uv).rgb;
    vec3 refracted = texture(rainSceneColor, uv + shift).rgb;
    // Only a bright patch in the captured scene supplies reflected sunlight.
    // Using the weakest channel keeps saturated fixture strips out of this term.
    float glare = smoothstep(0.62, 0.94, min(refracted.r, min(refracted.g, refracted.b)));
    sunTransmission = max(sunTransmission, vRainSunAlignment.y * glare);
    float shoulder = smoothstep(0.12, 0.82, abs(x));
    body = mix(background, refracted, 0.15 + (0.75 + 0.08 * headDetail) * shoulder);
    // Give the body some palette and sun fill even when refraction samples
    // a uniform field or cloud. Bright scene features retain their color.
    body += 0.095 * sky * (1.0 - clamp(body, 0.0, 1.0));
    float sourceBrightness = brightness(refracted);
    catchLight = shoulder * smoothstep(0.67, 0.96, sourceBrightness)
      * smoothstep(0.05, 0.24, sourceBrightness - brightness(background));
  }
  float grazing = 1.0 - 0.5 * (n0.z + n1.z);
  float fresnel = 0.0204 + 0.9796 * pow(grazing, 5.0);
  vec3 light = mix(body, sky, fresnel * (1.0 - catchLight));
  vec2 yRange = vec2(y - last, y - first);
  float sun = 0.0;
  if (vRainSunVisibility > 0.0)
    sun = shutterGlint(vRainSunHalf, x, chord, yRange, 56.0, pixelVariance)
      * mix(1.0, 0.36, clamp(vRainSunHalf.z, 0.0, 1.0)) * vRainSunVisibility;
  float lamp = 0.0;
  if (any(greaterThan(vRainLampLight, vec3(0.0))))
    lamp = shutterGlint(vRainLampHalf, x, chord, yRange, 48.0, pixelVariance);
  float transmittedCore = sunTransmission * chord * chord * chord * chord;
  float sunResponse = mix(0.80, 1.20, vRainSweep.z);
  vec3 specular = modernRainSunColor * (${RAIN_SUN_GAIN} * sunResponse * (0.16 * sun + 0.8 * transmittedCore))
    + vRainLampLight * (2.4 * lamp);
  light += 0.70 * linearToOutputTexel(vec4(specular, 1.0)).rgb;
  float focus = max(catchLight, clamp(brightness(specular), 0.0, 1.0));
  float alpha = min(1.0, coverage * mix(shutterWeight, 1.0, 0.85 * focus));
  rainColor = vec4(light, alpha);
}
`;

const impactVertex = /* glsl */ `
${glslRainExposure}
${rainVertexPars}
${rainSunShadow}
${rainFixtureLighting}
uniform float rainWaveTime;
uniform float rainImpactRadius, rainImpactDensity;
uniform int rainImpactColumns;
flat out vec4 vImpact; // progress, receiver type, skew, and shape seed
flat out vec3 vImpactLeftLight, vImpactRightLight;

vec2 splashGlints(vec3 leftNormal, vec3 rightNormal, vec3 lightDirection, vec3 ray, float gloss) {
  vec3 halfVector = rainHalfVector(lightDirection, ray);
  vec2 alignment = vec2(dot(leftNormal, halfVector), dot(rightNormal, halfVector));
  return pow(clamp(alignment, 0.0, 1.0), vec2(gloss));
}

void main() {
  vImpact = vec4(0.0);
  vImpactLeftLight = vImpactRightLight = vec3(0.0);
  if (rainExposureEnabled < 0.5) {
    hideRain();
    return;
  }
  int cellsPerLayer = rainImpactColumns * rainImpactColumns;
  int layer = gl_InstanceID / cellsPerLayer;
  vec2 cell = rainCell(modernRainEye.xz, rainImpactColumns, ${IMPACT_CELL_SIZE}, gl_InstanceID % cellsPerLayer);
  const float splashRate = 2.0;
  float cycle = modernRainTime * splashRate / mix(0.66, 1.21, rainHash(vec3(cell, 3.0 + float(layer))))
    + rainHash(vec3(cell, 12.0 + float(layer)));
  vec3 eventSeed = vec3(cell, floor(cycle) * 2.0 + float(layer));
  // A splash occupies more of the shorter cycle so its bounce lasts as long.
  float progress = fract(cycle) / (0.22 * splashRate);
  float density = clamp(rainImpactDensity - float(layer), 0.0, 1.0);
  if (progress >= 1.0 || rainHash(eventSeed + 10.2) >= density * 0.75) {
    hideRain();
    return;
  }
  vec2 cellOffset = vec2(rainHash(eventSeed + 16.0), rainHash(eventSeed + 23.0));
  vec2 xz = (cell + cellOffset) * ${IMPACT_CELL_SIZE};
  // Keep small sprites on the texel centre whose surface was captured.
  vec2 texels = vec2(textureSize(rainExposureMap, 0));
  vec2 coord = (xz - rainExposureBounds.xy) * rainExposureBounds.zw;
  vec2 surfaceXZ = rainExposureBounds.xy + ((floor(coord * texels) + 0.5) / texels) / rainExposureBounds.zw;
  vec2 horizontalOffset = surfaceXZ - modernRainEye.xz;
  if (dot(horizontalOffset, horizontalOffset) >= rainImpactRadius * rainImpactRadius) {
    hideRain();
    return;
  }
  vec3 hit = rainExposureSample(xz);
  if (hit.x < -90000.0 || (hit.y > 0.5 && rainHash(eventSeed + 47.6) > 0.38)) {
    hideRain();
    return;
  }
  float surfaceY = hit.x + 0.018;
  if (hit.y > 0.5) {
    vec2 wave = sin(surfaceXZ * ${WATER_WAVE_FREQUENCY} + rainWaveTime);
    surfaceY = hit.x + hit.z * (wave.x + wave.y) + 0.035;
  }
  vec3 world = vec3(surfaceXZ.x, surfaceY, surfaceXZ.y);
  vec3 eyeRay = world - modernRainEye;
  float distanceToEye = length(eyeRay);
  if (distanceToEye >= rainImpactRadius || distanceToEye < 0.35) {
    hideRain();
    return;
  }
  float size = rainHash(eventSeed + 79.1);
  float shape = rainHash(eventSeed + 83.7);
  bool flatSplat = shape >= ${FLAT_SPLAT_THRESHOLD};
  float width = mix(0.24, 0.54, size) * (flatSplat ? 1.55 : 1.0);
  vec4 viewBase = viewMatrix * vec4(world, 1.0);
  vec4 baseClip = projectionMatrix * viewBase;
  if (outsideRainView(baseClip, baseClip, width * 1.15)) {
    hideRain();
    return;
  }
  vec3 offset, sprayAxis;
  vec3 surfaceNormal = vec3(0.0, 1.0, 0.0);
  if (flatSplat) {
    // Project the fan onto the receiver. Reject height jumps at edges so
    // an adjacent roof or terrain ledge cannot tip the footprint upright.
    vec2 slope;
    if (hit.y > 0.5) {
      slope = hit.z * ${WATER_WAVE_FREQUENCY} * cos(surfaceXZ * ${WATER_WAVE_FREQUENCY} + rainWaveTime);
    } else {
      vec2 stepXZ = 1.0 / (texels * rainExposureBounds.zw);
      vec3 nextX = rainExposureSample(surfaceXZ + vec2(stepXZ.x, 0.0));
      vec3 nextZ = rainExposureSample(surfaceXZ + vec2(0.0, stepXZ.y));
      vec2 grade = (vec2(nextX.x, nextZ.x) - hit.x) / stepXZ;
      slope = grade * (1.0 - smoothstep(vec2(0.75), vec2(1.15), abs(grade)))
        * (1.0 - vec2(nextX.y, nextZ.y));
    }
    float angle = cellOffset.y * 6.283185;
    float c = cos(angle), s = sin(angle);
    surfaceNormal = normalize(vec3(-slope.x, 1.0, -slope.y));
    sprayAxis = normalize(vec3(c, dot(slope, vec2(c, s)), s));
    vec2 footprint = mat2(c, s, -s, c) * vec2(position.x, 0.5 - position.y) * width;
    offset = vec3(footprint.x, dot(slope, footprint), footprint.y);
  } else {
    sprayAxis = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
    vec3 cameraUp = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
    vec3 up = normalize(mix(vec3(0.0, 1.0, 0.0), cameraUp, smoothstep(0.48, 0.95, -eyeRay.y / distanceToEye)));
    offset = (sprayAxis * position.x + up * position.y * 0.65) * width;
    sprayAxis.y = 0.0; // Keep the reflection tilt tangent to the ground as the camera rolls.
  }
  gl_Position = baseClip + projectionMatrix * viewMatrix * vec4(offset, 0.0);
  vImpact = vec4(progress, hit.y, cellOffset.x, shape);
  vRainUv = uv;
  vec4 tint = rainTint(eventSeed);
  float lightSeed = rainHash(eventSeed + 67.4);
  float opacity = mix(0.14, 1.42, smoothstep(0.04, 0.92, rainHash(eventSeed + 35.1)));
  vRainAlpha = (1.0 - smoothstep(rainImpactRadius * 0.55, rainImpactRadius, distanceToEye))
    * (1.0 - smoothstep(0.68, 1.0, progress)) * opacity * tint.a;
  vec3 ray = eyeRay / distanceToEye;
  vec3 samplePoint = world + vec3(0.0, 0.10, 0.0);
  float sunlight = rainSunVisibility(samplePoint, -viewBase.z);
  float backlit = sunlight * pow(max(0.0, dot(ray, modernRainSunDirection)), 4.0);
  vRainColor = rainRadiance(backlit, mix(0.32, 1.0, lightSeed), tint.rgb);

  // The two sides of the curling spray catch light at different angles.
  // Rotate their normals through the bounce while keeping each event's tilt stable.
  vec3 crest = surfaceNormal + cross(surfaceNormal, sprayAxis) * (1.4 * cellOffset.x - 0.7);
  vec3 tilt = sprayAxis * mix(0.25, 1.15, size) * mix(0.65, 1.4, progress);
  vec3 leftNormal = normalize(crest - tilt), rightNormal = normalize(crest + tilt);
  float gloss = mix(9.0, 28.0, lightSeed);
  vec2 sun = vec2(0.0), local = vec2(0.0);
  if (sunlight > 0.0)
    sun = sunlight * splashGlints(leftNormal, rightNormal, modernRainSunDirection, ray, gloss);
  vec3 lampDirection;
  vec3 lamp = rainFixtureLight(samplePoint, 1.0, lampDirection);
  if (any(greaterThan(lamp, vec3(0.0))))
    local = splashGlints(leftNormal, rightNormal, lampDirection, ray, gloss);
  vImpactLeftLight = modernRainSunColor * (1.35 * sun.x) + lamp * (0.08 + 1.6 * local.x);
  vImpactRightLight = modernRainSunColor * (1.35 * sun.y) + lamp * (0.08 + 1.6 * local.y);
}
`;

const impactFragment = /* glsl */ `
${rainFragmentPars}
flat in vec4 vImpact;
flat in vec3 vImpactLeftLight, vImpactRightLight;

float splashBead(vec2 uv, vec2 center, float radius, float pixel) {
  vec2 delta = (uv - center) * vec2(1.0, 0.72);
  return 1.0 - smoothstep(radius * 0.28, radius + pixel, length(delta));
}

void main() {
  vec2 uv = vec2(vRainUv.x * 2.0 - 1.0, vRainUv.y);
  bool flatSplat = vImpact.w >= ${FLAT_SPLAT_THRESHOLD};
  if (flatSplat) uv.y = uv.y * 2.0 - 1.0;
  float pixel = clamp(length(fwidth(uv)) * 0.46, 0.016, 0.09);
  if (outsideRainPortal()) discard;
  float t = vImpact.x;
  float skew = 2.0 * vImpact.z - 1.0;
  float spray, base;
  if (flatSplat) {
    // Dots spread outward quickly from a short-lived, filled wash.
    float spread = 0.12 + 0.71 * t * (2.0 - t);
    spray = splashBead(uv, spread * vec2(-1.0, 0.18 * skew), 0.046, pixel);
    spray += splashBead(uv, spread * vec2(0.89, -0.27), 0.045, pixel);
    spray += splashBead(uv, spread * vec2(0.40 + 0.17 * skew, 0.72), 0.040, pixel);
    spray += splashBead(uv, spread * vec2(-0.47, -0.64 + 0.11 * skew), 0.038, pixel);
    spray += splashBead(uv, spread * vec2(-0.32, 0.49), 0.033, pixel);
    float center = length((uv - vec2(0.12 * skew * t, 0.0)) * vec2(0.81, 1.35));
    base = (1.0 - smoothstep(0.05, 0.15 + 0.39 * t, center))
      * (1.0 - smoothstep(0.10, 0.51, t));
  } else {
    float flatness = smoothstep(0.12, ${FLAT_SPLAT_THRESHOLD}, vImpact.w);
    float spread = (0.11 + 0.55 * t) * mix(0.94, 1.24, flatness);
    float height = 4.0 * t * (1.0 - t) * mix(0.86, 0.24, flatness);
    spray = splashBead(uv, vec2(-spread, height * (0.74 + 0.15 * skew)), 0.041, pixel);
    spray += splashBead(uv, vec2(spread * 0.87, height * (0.80 - 0.12 * skew)), 0.041, pixel);
    float drift = skew * (0.10 + mix(0.09, 0.32, flatness) * t);
    spray += splashBead(uv, vec2(drift, height * 0.95), 0.037, pixel);
    base = exp(-mix(6.4, 4.7, flatness) * abs(uv.x)) * exp(-18.0 * uv.y)
      * (1.0 - smoothstep(0.12, 0.38, t));
  }
  vec3 glint = mix(vImpactLeftLight, vImpactRightLight, smoothstep(-0.18, 0.18, uv.x));
  float catchLight = clamp(brightness(glint), 0.0, 1.0);
  float alpha = min(1.0, (spray * (mix(0.47, 0.38, vImpact.y) + 0.30 * catchLight) + base * 0.24) * vRainAlpha);
  if (alpha < 0.003) discard;
  // Small beads catch glints while the wash stays close to its base color.
  vec3 color = vRainColor + glint * min(1.0, spray);
  rainColor = linearToOutputTexel(vec4(color, alpha));
}
`;

/** Draw seeded, world-anchored rain and nearby impacts without uploading
 * particle buffers. The same rain projection provides geometry shelter. */
export function createModernRain(
  engine: GameEngine,
  exposure: RainExposureUniforms,
) {
  const root = new Group();
  root.name = "Modern rain";
  root.visible = false;
  const uniforms = {
    ...exposure,
    rainWaveTime: { value: 0 },
    rainImpactRadius: { value: 0 },
    rainImpactColumns: { value: 1 },
    rainImpactDensity: { value: 0 },
    rainLampCount: { value: 0 },
    rainLampCenterRange: {
      value: Array.from({ length: MAX_RAIN_LIGHTS }, () => new Vector4()),
    },
    rainLampAxisExtent: {
      value: Array.from({ length: MAX_RAIN_LIGHTS }, () => new Vector4()),
    },
    rainLampNormal: {
      value: Array.from({ length: MAX_RAIN_LIGHTS }, () => new Vector3()),
    },
    rainLampColor: {
      value: Array.from({ length: MAX_RAIN_LIGHTS }, () => new Color()),
    },
    modernRainEye: { value: new Vector3() },
    modernRainPortal: { value: new Vector4() },
    modernRainPortalNdc: { value: new Vector4(-1, -1, 1, 1) },
    modernRainViewport: { value: new Vector2(1, 1) },
    modernRainTime: { value: 0 },
    modernRainDensity: { value: 0 },
    modernRainPalette: {
      value: Array.from({ length: 3 }, () => new Vector4(0.6, 0.6, 0.6, 1)),
    },
    modernRainColorCount: { value: 1 },
    modernRainGust: { value: 0 },
    modernRainRadius: { value: 0 },
    modernRainColumns: { value: 1 },
    modernRainSpeed: { value: new Vector2() },
    modernRainSize: { value: new Vector2() },
    rainSceneColor: { value: null as FramebufferTexture | null },
    rainSceneReady: { value: false },
    rainSceneOrigin: { value: new Vector2() },
    modernRainWind: { value: new Vector2() },
    modernRainSunColor: waterLightUniforms.waterSunColor,
    modernRainSunDirection: sunHazeUniforms.atmosphereSunDirection,
  };
  const fixtures = getDirectFixtureSources(engine);
  let lastRevision = -1;
  let lastRadius = -1;
  const lastEye = new Vector3();
  const offset = new Vector3();
  function updateFixtures(eye: Vector3, rainRadius: number) {
    if (
      fixtures.revision === lastRevision &&
      rainRadius === lastRadius &&
      eye.distanceToSquared(lastEye) < FIXTURE_REFRESH_DISTANCE ** 2
    )
      return;
    lastRevision = fixtures.revision;
    lastRadius = rainRadius;
    lastEye.copy(eye);
    const candidates: { light: InteriorTerrainEmitter; score: number }[] = [];
    for (const group of fixtures.direct) {
      for (const light of group) {
        const { center, axis, halfLength, radius, radiance } = light;
        offset.subVectors(eye, center);
        const along = MathUtils.clamp(
          offset.dot(axis),
          -halfLength,
          halfLength,
        );
        const distanceSq = offset.addScaledVector(axis, -along).lengthSq();
        const reach = FIXTURE_RANGE_SCALE * radius;
        if (
          reach <= 0 ||
          distanceSq > (rainRadius + FIXTURE_REFRESH_DISTANCE + reach) ** 2
        )
          continue;
        const score =
          Math.max(radiance.r, radiance.g, radiance.b) / (9 + distanceSq);
        candidates.push({ light, score });
      }
    }
    candidates.sort((a, b) => b.score - a.score);
    const count = Math.min(MAX_RAIN_LIGHTS, candidates.length);
    uniforms.rainLampCount.value = count;
    for (let i = 0; i < count; i++) {
      const { center, axis, normal, radius, halfLength, radiance } =
        candidates[i].light;
      uniforms.rainLampCenterRange.value[i].set(
        center.x,
        center.y,
        center.z,
        1 / (FIXTURE_RANGE_SCALE * radius) ** 2,
      );
      uniforms.rainLampAxisExtent.value[i].set(
        axis.x,
        axis.y,
        axis.z,
        halfLength,
      );
      uniforms.rainLampNormal.value[i].copy(normal);
      uniforms.rainLampColor.value[i].copy(radiance);
    }
  }
  let clip: DIFVisibilityRect = [-1, -1, 1, 1];
  const viewport = new Vector4();
  const streaks = new Mesh(
    quadGeometry(),
    new ShaderMaterial({
      name: "Rain streaks",
      uniforms: { ...UniformsUtils.clone(UniformsLib.lights), ...uniforms },
      lights: true,
      vertexShader: streakVertex,
      fragmentShader: streakFragment,
      transparent: true,
      depthWrite: false,
      toneMapped: false,
      glslVersion: GLSL3,
    }),
  );
  const impacts = new Mesh(
    quadGeometry(),
    new ShaderMaterial({
      name: "Raindrop impacts",
      uniforms: { ...UniformsUtils.clone(UniformsLib.lights), ...uniforms },
      lights: true,
      vertexShader: impactVertex,
      fragmentShader: impactFragment,
      transparent: true,
      depthWrite: false,
      toneMapped: false,
      glslVersion: GLSL3,
    }),
  );
  streaks.renderOrder = 51;
  impacts.renderOrder = 52;
  streaks.frustumCulled = impacts.frustumCulled = false;
  const lastViewport = new Vector4(NaN, NaN, NaN, NaN);
  const lastClip = new Vector4();
  const updateViewport = (renderer: WebGLRenderer) => {
    renderer.getCurrentViewport(viewport);
    if (
      viewport.equals(lastViewport) &&
      lastClip.x === clip[0] &&
      lastClip.y === clip[1] &&
      lastClip.z === clip[2] &&
      lastClip.w === clip[3]
    )
      return;
    lastViewport.copy(viewport);
    lastClip.fromArray(clip);
    const rect = roundZoneViewport(clip, viewport.z, viewport.w);
    uniforms.modernRainPortal.value.set(
      viewport.x + rect[0],
      viewport.y + rect[1],
      viewport.x + rect[2],
      viewport.y + rect[3],
    );
    uniforms.modernRainViewport.value.set(
      Math.max(viewport.z, 1),
      Math.max(viewport.w, 1),
    );
    const { x: width, y: height } = uniforms.modernRainViewport.value;
    uniforms.modernRainPortalNdc.value.set(
      (2 * rect[0]) / width - 1,
      (2 * rect[1]) / height - 1,
      (2 * rect[2]) / width - 1,
      (2 * rect[3]) / height - 1,
    );
  };
  impacts.onBeforeRender = updateViewport;
  const bufferSize = new Vector2();
  streaks.onBeforeRender = (renderer) => {
    updateViewport(renderer);
    uniforms.rainSceneReady.value = false;
    if (renderer.getRenderTarget() || renderer.xr.isPresenting) return;
    renderer.getDrawingBufferSize(bufferSize);
    // Round the allocation out to whole tiles so a moving portal does not
    // reallocate the capture texture every time its pixel bounds change.
    const portal = uniforms.modernRainPortal.value;
    const tile = REFRACTION_CAPTURE_TILE;
    const left = Math.max(0, Math.floor(portal.x / tile) * tile);
    const bottom = Math.max(0, Math.floor(portal.y / tile) * tile);
    const width =
      Math.min(bufferSize.x, Math.ceil(portal.z / tile) * tile) - left;
    const height =
      Math.min(bufferSize.y, Math.ceil(portal.w / tile) * tile) - bottom;
    if (width <= 0 || height <= 0) return;
    let color = uniforms.rainSceneColor.value;
    if (color?.image.width !== width || color.image.height !== height) {
      color?.dispose();
      color = new FramebufferTexture(width, height);
      color.minFilter = color.magFilter = LinearFilter;
      uniforms.rainSceneColor.value = color;
    }
    const origin = uniforms.rainSceneOrigin.value.set(left, bottom);
    renderer.copyFramebufferToTexture(color, origin);
    uniforms.rainSceneReady.value = true;
  };
  root.add(streaks, impacts);

  return {
    root,
    setFrame(input: ModernRainFrame) {
      const intensity = MathUtils.clamp(input.intensity, 0, 2);
      root.visible = intensity > 0;
      if (!root.visible) return;
      const radius = MathUtils.clamp(
        input.maxRadius * 2,
        6,
        MAX_MODERN_RAIN_RADIUS,
      );
      const wind = uniforms.modernRainWind.value.set(
        input.wind.x,
        input.wind.z,
      );
      uniforms.modernRainGust.value =
        Math.min(1, wind.length()) * input.gustStrength;
      // Bound the lattice cost for unusually steep custom fields while preserving their slope.
      const slantedRadius =
        Math.min(radius, NEAR_RAIN_RADIUS) *
          Math.min(2, Math.sqrt(1 + wind.lengthSq())) +
        (GUST_AMPLITUDE + CURL_AMPLITUDE) * uniforms.modernRainGust.value;
      const columns = Math.ceil(slantedRadius / RAIN_CELL_SIZE) * 2 + 1;
      streaks.geometry.instanceCount =
        columns ** 2 * RAIN_BANDS * Math.ceil(intensity * RAIN_LAYERS_PER_BAND);
      const impactRadius = MathUtils.clamp(
        input.maxRadius,
        6,
        MAX_IMPACT_RADIUS,
      );
      const impactColumns = 2 * Math.ceil(impactRadius / IMPACT_CELL_SIZE) + 1;
      uniforms.rainImpactRadius.value = impactRadius;
      uniforms.rainImpactColumns.value = impactColumns;
      uniforms.rainImpactDensity.value = input.impactIntensity;
      impacts.geometry.instanceCount =
        impactColumns ** 2 * Math.ceil(input.impactIntensity);
      updateFixtures(input.position, radius);
      uniforms.rainWaveTime.value = getWaterTime();
      uniforms.modernRainEye.value.copy(input.position);
      uniforms.modernRainTime.value = input.time;
      uniforms.modernRainDensity.value = intensity;
      const palette = uniforms.modernRainPalette.value;
      uniforms.modernRainColorCount.value = Math.max(
        1,
        Math.min(input.colors.length, palette.length),
      );
      for (let i = 0; i < uniforms.modernRainColorCount.value; i++) {
        if (input.colors[i]) palette[i].fromArray(input.colors[i]);
        else palette[i].set(0.6, 0.6, 0.6, 1);
      }
      uniforms.modernRainRadius.value = radius;
      uniforms.modernRainColumns.value = columns;
      uniforms.modernRainSpeed.value.set(
        input.minVelocity * STOCK_RAIN_REFERENCE_FPS,
        input.maxVelocity * STOCK_RAIN_REFERENCE_FPS,
      );
      uniforms.modernRainSize.value.set(input.sizeX, input.sizeY);
      clip = input.clip;
    },
    dispose() {
      uniforms.rainSceneColor.value?.dispose();
      for (const mesh of [streaks, impacts]) {
        mesh.geometry.dispose();
        mesh.material.dispose();
      }
    },
  };
}
