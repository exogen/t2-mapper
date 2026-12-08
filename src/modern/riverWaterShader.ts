import { sandContactGlsl, shoreWashGlsl } from "./shoreWashShader";
import { WATER_WAVE_FREQUENCY } from "../collision/waterLevel";

export const RIVER_REFLECTION_DISTANCE = 235;

export const bankHeightGlsl = /* glsl */ `
uniform sampler2D uBankHeights;
uniform float uTerrainSpan;
float bankHeight(vec2 worldXZ) {
  // Torque columns run along Three Z, rows along Three X.
  ivec2 size = textureSize(uBankHeights, 0);
  vec2 grid = (worldXZ.yx / uTerrainSpan + 0.5) * vec2(size);
  ivec2 cell = ivec2(floor(grid)) & (size - 1);
  vec2 f = fract(grid);
  vec4 h = texelFetch(uBankHeights, cell, 0);
  bool splitAD = ((cell.x ^ cell.y) & 1) == 0;
  float diagonal = splitAD ? min(f.x, f.y) : max(0.0, f.x + f.y - 1.0);
  return h.x + dot(h.yz, f) + h.w * diagonal;
}
`;

/** Smoothed terrain gradient and bed height for both sides of the waterline. */
export const bankProfileGlsl = /* glsl */ `
vec3 bankProfile(vec2 p, float bed) {
  #if defined(WATER_BLUE_RIVER) || defined(WATER_DAMP_SAND)
  const float radius = 2.4;
  #else
  const float radius = 0.72;
  #endif
  vec2 x = vec2(radius, 0.0);
  vec4 beds = vec4(bankHeight(p+x), bankHeight(p-x),
                   bankHeight(p+x.yx), bankHeight(p-x.yx));
  // An empty terrain square has no bank surface to average in.
  beds = mix(vec4(bed), beds, greaterThan(beds, vec4(-1000.0)));
  vec2 gradient = (beds.xz - beds.yw) / (2.0*radius);
  return vec3(gradient,dot(beds,vec4(0.25)));
}
`;

/** Approximate the reflected ray's travel to the actual riverbank on the
 * coarse native water grid. The fine normal distorts that lookup per pixel. */
export const riverVertexPars = /* glsl */ `
#ifdef WATER_RIVER
${bankHeightGlsl}
uniform bool uRiverSceneReady;
varying vec2 vRiverBank;
vec2 riverBank(vec3 p, vec3 toEye, vec2 slope) {
  float reach = 180.0;
  #ifdef WATER_BLUE_RIVER
    // The small pools span only a handful of native water triangles. Resolve
    // their reflected skyline per pixel so it doesn't follow that coarse grid.
    return vec2(0.0, reach);
  #else
  if (uTerrainSpan <= 0.0) return vec2(4.0, reach);
  bool trace = uRiverSceneReady && dot(toEye,toEye) < 256.0*256.0;
  #ifndef WATER_SWAMP
    if (!trace) return vec2(0.0, reach);
  #endif
  float depth = p.y - bankHeight(p.xz);
  if (trace && depth > -3.0) {
    vec3 ray = reflect(-normalize(toEye), normalize(vec3(-slope.x,1.0,-slope.y)));
    float prevDist = 0.0, prevGap = max(0.01, depth);
    float dist = 5.0;
    for (int i = 0; i < 6; ++i) {
      vec3 probe = p + ray * dist;
      float h = bankHeight(probe.xz);
      float gap = probe.y - h;
      if (gap < 0.0) {
        reach = mix(prevDist, dist, prevGap / (prevGap - gap));
        break;
      }
      prevDist = dist;
      prevGap = max(0.01, gap);
      dist = dist * 2.0 + 2.0;
    }
  }
  return vec2(depth, reach);
  #endif
}
#endif
`;

export const riverFragmentPars = /* glsl */ `
#ifdef WATER_RIVER
${bankHeightGlsl}
uniform sampler2D uRiverScene;
uniform mat4 uRiverProjection;
uniform bool uRiverSceneReady;
varying vec2 vRiverBank;

${shoreWashGlsl}
${bankProfileGlsl}
#ifdef WATER_BLUE_RIVER
${sandContactGlsl}
#endif

vec2 surfaceWave(float height) {
  return vec2(height-uRiverLevel, (vWaveSlope.x+vWaveSlope.y)/${WATER_WAVE_FREQUENCY});
}

// Contact, litter accumulation and optical depth share the displaced surface.
// The contact uses the exact intersecting triangle. A short cross filter rounds
// triangle creases in the shading and estimates metres along the bank.
void riverShore(vec3 surface, vec2 dx, vec2 dy, float sunVisibility, out float depth, out float contact, out vec4 marks) {
  float bed = bankHeight(surface.xz);
  depth = max(surface.y - bed, 0.0);
  contact = 1.0;
  marks = vec4(0);
  if (depth >= 4.0) return;
  vec3 profile = bankProfile(surface.xz, bed);
  vec2 gradient = profile.xy;
  #ifdef WATER_BLUE_RIVER
  contact = sandContact(surface.xz, bed-surface.y, profile.z-surface.y, gradient).y;
  depth = max(0.0, depth + 0.35*(bed-profile.z));
  #else
  float grade = length(gradient);
  float shoreDistance = depth / clamp(grade, 0.05, 1.9);
  float eddy = shorePatch(surface.xz*0.32);
  float grit = shorePatch(surface.xz*2.3);
  float width = 0.28 + 0.67*eddy + 0.27*grit;
  contact = smoothstep(0.0, width, shoreDistance);
  marks = shoreMarks(surface.xz, surface.y-bed, gradient, surfaceWave(surface.y), vDistance, eddy, grit,
                     dx, dy, sunVisibility);
  float rounding = 1.0 - smoothstep(1.2, 4.0, depth);
  depth = max(0.0, depth + rounding*0.5*(bed-profile.z));
  // Mottled silt breaks up broad, even contours in the shallow optical path.
  depth *= 1.0 + rounding * (0.22*(eddy-0.5) + 0.09*(grit-0.5));
  #endif
}

// A near submerged ridge can remain a razor-sharp terrain silhouette through
// alpha blending. Filter a fraction of the transmitted scene through the
// rippled surface, retaining the live framebuffer for the rest.
vec4 shallowTransmission(vec3 p, vec3 eye, vec3 normal, float depth, float contact, float sunVisibility) {
  if (!uRiverSceneReady || vDistance >= 60.0 || depth >= 5.0 || depth <= 0.0) return vec4(0);
  float weight = contact * smoothstep(0.0, 0.32, depth) * (1.0 - smoothstep(2.5, 5.0, depth))
               * (1.0 - smoothstep(32.0, 60.0, vDistance));
  vec3 ray = refract(-eye, normal, 0.75);
  // Bound the shift at low viewing angles, where an off-screen bed cannot
  // be reconstructed from this capture. Project into the frame that owns it.
  vec3 straight = -eye / max(eye.y, 0.10);
  vec3 bent = ray / max(-ray.y, 0.5);
  vec3 shift = (bent - straight)*depth;
  vec3 probe = p + straight*depth + shift / (1.0 + length(shift)/0.30);
  vec4 clip = uRiverProjection * vec4(probe, 1);
  if (clip.w <= 0.01) return vec4(0);
  vec2 uv = clip.xy / clip.w * 0.5 + 0.5;
  vec2 border = min(uv, 1.0-uv);
  weight *= smoothstep(0.012, 0.06, min(border.x,border.y));
  if (weight <= 0.001) return vec4(0);
  vec2 pixel = 1.0 / vec2(textureSize(uRiverScene, 0));
  #ifdef WATER_BLUE_RIVER
    // Clear water preserves the sand and rock grain through the moving surface.
    vec3 bed = torqueSRGBToLinear(texture2D(uRiverScene, uv).rgb);
    float path = depth / max(0.5, -ray.y);
    vec3 transmit = exp(-path * vec3(0.46, 0.34, 0.31));
    vec3 scatter = vec3(0.027, 0.090, 0.125) * mix(0.55, 1.0, sunVisibility);
    #ifdef TONE_MAPPING
      scatter = toneMapping(scatter);
    #endif
    #ifdef WATER_BLUE_CURRENT
      vec2 bottom = p.xz + bent.xz * depth;
      float localDepth = clamp(p.y - bankHeight(bottom), 0.0, 4.0);
      bottom = p.xz + bent.xz * localDepth;
      // Project the sun onto the bed. Different wave headings carry the
      // light folds past each other, independent of camera movement.
      vec2 lightUV = (bottom + atmosphereSunDirection.xz * localDepth * 0.65) / 3.1;
      vec2 flow = vec2(0.033, -0.022) * uTime;
      vec2 curl = vec2(sin(lightUV.y*2.9 + uTime*0.56), cos(lightUV.x*3.3 - uTime*0.43));
      float a = texture2D(uBlueCurrent, lightUV + 0.044*curl + flow).a;
      float b = texture2D(uBlueCurrent, rotateUV(lightUV, 0.76)*1.19 - flow*0.7).a;
      float focus = exp2(3.0 * (max(a,b)*255.0 - 32.0)/223.0) - 1.0;
      float sun = sunVisibility * smoothstep(0.0, 0.30, atmosphereSunDirection.y);
      bed *= 1.0 + waterSunColor * sun * (focus - 1.25) * 0.23 * exp(-0.9*path);
    #endif
    return vec4(torqueLinearToSRGB(bed * transmit + (1.0 - transmit) * scatter), weight);
  #else
  vec2 radius = pixel * clamp(0.07*min(depth,1.8)/(clip.w*pixel.y), 0.8, 7.0);
  vec2 a = radius*vec2(0.91,0.41), b = radius*vec2(-0.41,0.91);
  vec3 bed = 0.32 * texture2D(uRiverScene, uv).rgb
    + 0.17 * (texture2D(uRiverScene, uv+a).rgb + texture2D(uRiverScene, uv-a).rgb
            + texture2D(uRiverScene, uv+b).rgb + texture2D(uRiverScene, uv-b).rgb);
  return vec4(bed, weight*0.66);
  #endif
}

vec3 bankReflection(vec3 fallback, vec3 ray, vec3 p, float distanceToEye) {
  if (!uRiverSceneReady || distanceToEye >= ${RIVER_REFLECTION_DISTANCE}.0 || ray.y <= -0.08) return fallback;
  #ifdef WATER_BLUE_RIVER
  float dist = 1.5, last = 0.0, reach = 0.0, first = 0.0;
  float horizon = -1.0, nearRidge = 0.0;
  for (int i=0; i<9; ++i) {
    vec3 point = p + ray * dist;
    float angle = (bankHeight(point.xz) - point.y) / dist;
    if (angle > horizon) {
      nearRidge = dist;
      horizon = angle;
    }
    if (angle > 0.0 && reach == 0.0) { first = last; reach = dist; }
    if (horizon > 0.025) break;
    last = dist;
    dist = dist*1.67 + 1.5;
  }
  // The fine ripples reflect a small cone about the view ray. Blend the sky
  // and hillside across this cone, especially along a nearly tangent ridge.
  float ridgeWeight = smoothstep(-0.020, 0.025, horizon);
  if (ridgeWeight <= 0.0) return fallback;
  if (reach == 0.0) {
    reach = nearRidge;
  } else {
    for (int j=0; j<3; ++j) {
      float mid = 0.5*(first+reach);
      vec3 probe = p + ray*mid;
      if (probe.y < bankHeight(probe.xz)) reach = mid;
      else first = mid;
    }
  }
  #else
  float reach = vRiverBank.y;
  #endif
  vec4 clip = uRiverProjection * vec4(p + ray * reach, 1.0);
  if (clip.w <= 0.01) return fallback;
  vec2 uv = clip.xy / clip.w * 0.5 + 0.5;
  vec2 edge = min(uv, 1.0 - uv);
  float border = min(edge.x,edge.y);
  #ifdef WATER_BLUE_RIVER
  // Retain the last visible bank for rays that have just left the capture.
  // A ray that clears the terrain uses the mission sky at every screen UV.
  uv = clamp(uv, vec2(0.002), vec2(0.998));
  float blend = ridgeWeight * smoothstep(-0.17, 0.0, border) * (1.0 - smoothstep(150.0, ${RIVER_REFLECTION_DISTANCE}.0, distanceToEye));
  #else
  if (border <= 0.01) return fallback;
  float blend = smoothstep(0.01, 0.12, border) * smoothstep(-0.08, -0.04, ray.y) *
    (1.0 - smoothstep(150.0, ${RIVER_REFLECTION_DISTANCE}.0, distanceToEye));
  #endif
  return mix(fallback, torqueSRGBToLinear(texture2D(uRiverScene, uv).rgb), blend);
}
#endif
`;
