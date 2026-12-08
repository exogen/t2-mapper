export * from "./rainSurfaceWeather";
import { rainSurfaceUniforms } from "./rainSurfaceWeather";
import {
  insertAfterChunk,
  insertBeforeChunk,
  type ShaderSource,
} from "../shaderUtils";

const BELOW_WORLD = -100000;

export const glslRainExposure = /* glsl */ `
uniform sampler2D rainExposureMap;
uniform vec4 rainExposureBounds;
uniform vec2 rainExposureVertical;
uniform float rainExposureEnabled;

// The height map is an orthographic view from above, with +X to the right
// and -Z toward the top. Alpha identifies empty, solid and water samples.
vec3 rainExposureSample(vec2 worldXZ) {
  if (rainExposureEnabled < 0.5) return vec3(${BELOW_WORLD}.0, 0.0, 0.0);
  vec2 uv = (worldXZ - rainExposureBounds.xy) * rainExposureBounds.zw;
  if (any(lessThan(uv, vec2(0.0))) || any(greaterThanEqual(uv, vec2(1.0)))) {
    return vec3(${BELOW_WORLD}.0, 0.0, 0.0);
  }
  vec4 hit = texture2D(rainExposureMap, vec2(uv.x, 1.0 - uv.y));
  if (hit.a < 0.25) return vec3(${BELOW_WORLD}.0, 0.0, 0.0);
  // Three's RGBDepthPacking, with a separate alpha for the receiver type.
  float water = step(0.9, hit.a);
  // Water reserves the least significant depth byte for its signed wave amplitude.
  // The remaining 16 depth bits resolve the surface to within a centimetre.
  float encoded = (hit.b * 255.0 - 128.0) / 127.0;
  float amplitude = water * encoded / max(1.0 / 127.0, 1.0 - abs(encoded));
  hit.b *= 1.0 - water;
  float depth = dot(hit.rgb, vec3(255.0 / 256.0, 255.0 / 65536.0, 1.0 / 65536.0));
  return vec3(rainExposureVertical.x + (1.0 - depth) * rainExposureVertical.y, water, amplitude);
}

float rainExposureHeight(vec2 worldXZ) {
  return rainExposureSample(worldXZ).x;
}

float rainExposureMask(vec3 worldPosition) {
  vec2 hit = rainExposureSample(worldPosition.xz).xy;
  // Account for a texel on sloping terrain and for the water's moving surface.
  float allowance = mix(0.35, 0.65, hit.y);
  return smoothstep(-allowance, -0.07, worldPosition.y - hit.x);
}`;

const glslRainSurfaceHash = /* glsl */ `
float rainSurfaceHash(vec2 position) {
  vec3 p = fract(vec3(position.xyx) * 0.1031);
  p += dot(p, p.yzx + 33.33);
  return fract((p.x + p.y) * p.z);
}
`;

const glslRainRings = /* glsl */ `
${glslRainSurfaceHash}
uniform float rainSurfaceIntensity;
uniform float rainSurfaceTime;

vec2 rainRingInCell(vec2 local, vec2 cell, vec2 offset, float edge, float chance, float scale) {
  float seed = rainSurfaceHash(cell + offset);
  float cycle = rainSurfaceTime * mix(0.94, 2.1, seed) + seed * 37.0;
  float age = fract(cycle);
  float dropChance = rainSurfaceHash(cell + floor(cycle) * vec2(0.713, -0.371));
  if (dropChance > clamp(rainSurfaceIntensity * chance, 0.0, 0.96) || age > 0.54) return vec2(0.0);
  vec2 center = 0.30 + 0.40 * vec2(seed, rainSurfaceHash(cell + vec2(7.2, 3.8)));
  vec2 delta = (local - center) / scale;
  float distance = length(delta);
  float radius = mix(0.10, 0.24, rainSurfaceHash(cell + vec2(-8.2, 1.6))) * (age / 0.54);
  float band = 1.0 - smoothstep(edge * 0.45, edge, abs(distance - radius));
  float damping = smoothstep(0.015, 0.07, age) * (1.0 - smoothstep(0.18, 0.54, age));
  float slope = clamp((distance - radius) / edge, -1.0, 1.0) * band * damping;
  return delta / max(0.001, distance) * slope;
}

vec2 rainRingSlope(vec2 worldXZ, float spacing, vec2 offset, float footprint, float chance, float scale) {
  vec2 grid = worldXZ / spacing + offset;
  vec2 cell = floor(grid);
  vec2 local = fract(grid);
  float edge = 0.016 + min(0.045, footprint / (spacing * scale));
  vec2 slope = rainRingInCell(local, cell, offset, edge, chance, scale);
  // Centers lie in [0.30, 0.70]. Only a nearby border can admit a
  // neighboring ring. Both scales are constants at the call sites.
  float reach = scale * (0.24 + edge);
  vec2 nearCenter = min(local, 1.0 - local) + 0.30;
  vec2 side = sign(local - 0.5);
  if (scale > 1.0 && nearCenter.x < reach)
    slope += rainRingInCell(local - vec2(side.x, 0.0), cell + vec2(side.x, 0.0), offset, edge, chance, scale);
  if (scale > 1.0 && nearCenter.y < reach)
    slope += rainRingInCell(local - vec2(0.0, side.y), cell + vec2(0.0, side.y), offset, edge, chance, scale);
  if (scale > 1.0 && dot(nearCenter, nearCenter) < reach * reach)
    slope += rainRingInCell(local - side, cell + side, offset, edge, chance, scale);
  return slope;
}

`;

const wetnessResponse = {
  // Absorbency controls diffuse darkening. Gloss is separate, since porous
  // materials can darken without developing a smooth water film.
  terrain: { darken: 0.21, gloss: 0.19 },
  masonry: { darken: 0.18, gloss: 0.52 },
  bark: { darken: 0.24, gloss: 0.16 },
  foliage: { darken: 0.09, gloss: 0.34 },
  prop: { darken: 0.15, gloss: 0.48 },
} as const;

export function injectRainWetness(
  shader: ShaderSource,
  kind: keyof typeof wetnessResponse,
  physical = true,
) {
  const { darken, gloss } = wetnessResponse[kind];
  const guard = "!defined(TERRAIN_CONTACT_CAPTURE)";
  const fragmentGuard = `${guard} && (defined(OPAQUE) || defined(USE_ALPHATEST))`;
  Object.assign(shader.uniforms, rainSurfaceUniforms);
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "common",
    `#if ${guard}
varying vec3 vRainSurfaceWorld;
#endif`,
  );
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "worldpos_vertex",
    /* glsl */ `#if ${guard}
  vec4 rainSurfaceVertex = vec4(transformed, 1.0);
  #ifdef USE_BATCHING
    rainSurfaceVertex = batchingMatrix * rainSurfaceVertex;
  #endif
  #ifdef USE_INSTANCING
    rainSurfaceVertex = instanceMatrix * rainSurfaceVertex;
  #endif
  vRainSurfaceWorld = (modelMatrix * rainSurfaceVertex).xyz;
#endif`,
  );
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    "common",
    `#if ${fragmentGuard}
${glslRainExposure}
${kind === "masonry" ? glslRainRings : ""}
uniform float rainSurfaceWetness;
varying vec3 vRainSurfaceWorld;
#endif`,
  );
  shader.fragmentShader = insertBeforeChunk(
    shader.fragmentShader,
    physical ? "lights_physical_fragment" : "lights_lambert_fragment",
    /* glsl */ `#if ${fragmentGuard}
  if (rainSurfaceWetness > 0.0 && rainExposureEnabled > 0.5) {
    // Upward faces take direct rain. Some lower-angle vertical faces retain
    // a thinner film, but downward-facing and sheltered faces stay dry.
    float rainUp = dot(nonPerturbedNormal, viewMatrix[1].xyz);
    ${
      kind === "masonry"
        ? `// Use the physical plane for puddles even on a mesh with smoothed shading normals.
    vec3 surfaceDx = dFdx(vRainSurfaceWorld);
    vec3 surfaceDy = dFdy(vRainSurfaceWorld);
    vec3 face = cross(surfaceDx, surfaceDy);
    vec2 exposureUv = (vRainSurfaceWorld.xz - rainExposureBounds.xy) * rainExposureBounds.zw;
    bool levelDeck = face.y > length(face) * 0.994522 // within six degrees of up
      && all(greaterThanEqual(exposureUv, vec2(0.0))) && all(lessThan(exposureUv, vec2(1.0)));
    float footprint = max(length(surfaceDx.xz), length(surfaceDy.xz));`
        : ""
    }
    float rainFacing = smoothstep(-0.24, 0.18, rainUp);
    if (rainFacing > 0.001) {
      float rainWet = clamp(rainSurfaceWetness, 0.0, 1.0) * rainFacing * rainExposureMask(vRainSurfaceWorld);
      float rainFilm = rainWet * mix(0.36, 1.0, smoothstep(0.0, 0.88, rainUp));
      diffuseColor.rgb *= 1.0 - ${darken} * rainWet${physical ? " * (1.0 - 0.82 * metalnessFactor)" : ""};
      ${
        kind === "masonry"
          ? `if (levelDeck && rainWet > 0.001 && rainSurfaceIntensity > 0.0 && footprint < 0.27) {
        vec2 ripple = rainRingSlope(vRainSurfaceWorld.xz, 1.32, vec2(3.21, -1.74), footprint, 0.16, 1.0)
          * rainWet * (1.0 - smoothstep(0.072, 0.27, footprint));
        normal = normalize(normal + mat3(viewMatrix) * vec3(ripple.x, 0.0, ripple.y) * 0.52);
        // Baked DIF lighting also needs a small crest/trough contrast.
        diffuseColor.rgb *= 1.0 + 0.35 * dot(ripple, vec2(0.6, 0.8));
      }`
          : ""
      }
      ${
        physical
          ? kind === "terrain"
            ? `float filmGloss = mix(${gloss}, 0.045, smoothstep(0.56, 0.92, roughnessFactor));
      roughnessFactor *= 1.0 - filmGloss * rainFilm;`
            : `roughnessFactor *= 1.0 - ${gloss} * rainFilm;`
          : ""
      }
    }
  }
#endif`,
  );
}

export const glslRainWaterRipples = /* glsl */ `
${glslRainExposure}
${glslRainRings}
vec2 rainWaterSlope(vec3 worldPosition) {
  if (rainSurfaceIntensity <= 0.0 || rainExposureEnabled <= 0.5) return vec2(0.0);
  vec2 dx = dFdx(worldPosition.xz);
  vec2 dy = dFdy(worldPosition.xz);
  float footprint = max(length(dx), length(dy));
  float detail = 1.0 - smoothstep(0.072, 0.27, footprint);
  if (detail <= 0.0) return vec2(0.0);
  float exposed = rainExposureMask(worldPosition);
  if (exposed <= 0.001) return vec2(0.0);
  vec2 a = rainRingSlope(worldPosition.xz, 1.32, vec2(0.37, 0.63), footprint, 0.78, 2.0);
  vec2 b = rainRingSlope(worldPosition.xz, 1.90, vec2(7.81, -11.25), footprint, 0.78, 2.0);
  return (a + b * 0.83) * (0.46 * detail * exposed);
}
`;

export function injectFoliageRain(shader: ShaderSource) {
  Object.assign(shader.uniforms, rainSurfaceUniforms);
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "common",
    /* glsl */ `
    ${glslRainExposure}
    uniform float foliageRainIntensity, rainSurfaceTime;
    float leafHash(vec2 key) {
      vec3 p = fract(key.xyx * vec3(0.1031, 0.1030, 0.0973));
      p += dot(p, p.yzx + 33.33);
      return fract((p.x + p.y) * p.z);
    }
    float foliageImpulse(vec2 key, float catchArea) {
      // Stagger candidate arrivals per blade. Rain flux and blade area set
      // the probability of a strike without rephasing one already in flight.
      float seed = leafHash(key);
      float cycle = rainSurfaceTime * 1.6 + seed;
      vec2 event = vec2(seed * 127.1, floor(cycle));
      float arrival = leafHash(event.yx + 2.7);
      float age = (fract(cycle) - 0.44 * arrival) / 1.6;
      if (age <= 0.0 || age >= 0.32 || leafHash(event) >= foliageRainIntensity * catchArea) return 0.0;
      float impulse = exp(-14.0*age) * sin(38.0*age) * (1.0-smoothstep(0.24,0.32,age));
      return impulse * (0.74 + 0.38 * seed + 0.55 * arrival);
    }
    float foliageImpact(vec2 key, float catchArea, vec3 world) {
      float impulse = foliageImpulse(key, catchArea);
      return impulse == 0.0 ? 0.0 : impulse * rainExposureMask(world);
    }`,
  );
}
