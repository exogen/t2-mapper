import { injectMacroNormal } from "./macroNormal";
import { insertAfterChunk, type ShaderSource } from "../shaderUtils";
import {
  TERRAIN_BASE_REPEATS,
  TERRAIN_SIZE,
  TERRAIN_MACRO_NORMAL_METRES,
} from "../terrain";
import {
  TERRAIN_DETAIL_TEXELS_PER_UNIT,
  glslMudCoverage,
  faultPigmentGain,
  exposedRockBlend,
} from "../terrainMaterial";
import {
  lightRockSlice,
  mixedGrassSlice,
  mossyDirtSlice,
  terrainBaseSliceCount,
  terrainGroupCount,
  terrainHeightSlice,
  terrainProminenceSlice,
  terrainBroadSlopeRange,
  terrainGrainChannels,
  terrainGrainSlice,
  type TerrainCompanionSlices,
} from "./terrainSurfaceLayout";
// Slopes, sky occlusion and depth are in a single filtered texel. Trace from
// the ground plane down to the first visible wall of the authored height field.
const traceTerrainCrack = /* glsl */ `
vec2 traceTerrainCrack(vec3 uvLayer, vec2 dx, vec2 dy, vec2 travel, float depth) {
  vec2 stepUv = travel / 8.0;
  float previousGap = depth;
  for (int i = 1; i <= 8; i++) {
    vec2 uv = uvLayer.xy + float(i) * stepUv;
    float gap = textureGrad(terrainLayers, vec3(uv, uvLayer.z), dx, dy).a - float(i) / 8.0;
    if (gap <= 0.0) {
      float fraction = previousGap / (previousGap - gap);
      return uvLayer.xy + (float(i - 1) + fraction) * stepUv;
    }
    previousGap = gap;
  }
  return uvLayer.xy + travel;
}`;

export const stockCrackRelief = /* glsl */ `
    float strength = terrainCrackStrength * vTerrainDetailFade;
    if (strength > 0.0) {
      float layer = detailSurfaceSlice;
      vec4 crack = textureGrad(terrainLayers, vec3(crackUv, layer), crackDx, crackDy);
      float size = float(surfaceSize.x);
      float footprint = size * max(length(crackDx), length(crackDy));
      float resolved = 1.0 - smoothstep(0.75, 2.5, footprint);
      if (terrainParallaxStrength > 0.0 && resolved > 0.0 && crack.a > 0.0) {
        vec3 eye = isOrthographic ? vec3(0.0, 0.0, 1.0) : normalize(vViewPosition);
        float facing = dot(eye, normal);
        // Depth is vertical in metres. Account for the hillside under the
        // ray. One full depth byte spans 0.125 m at 62 detail texels/metre.
        vec2 eyeXZ = vec2(dot(eye, viewMatrix[2].xyz), dot(eye, viewMatrix[0].xyz));
        vec2 travel = -eyeXZ * (0.125 * ${TERRAIN_DETAIL_TEXELS_PER_UNIT.toFixed(1)}) * strength * terrainParallaxStrength
          * dot(normal, viewMatrix[1].xyz) / max(facing, 0.02);
        // Convert native paint texels to relief texels.
        travel *= size / float(textureSize(detailTexture, 0).x);
        // At most one relief texel per step. Ease out at grazing angles and
        // when minified, where a wall occupies less than a screen pixel.
        travel *= min(1.0, 8.0 / max(length(travel), 0.001)) * resolved * smoothstep(0.02, 0.15, facing);
        if (length(travel) * crack.a > 0.025) {
          crackUv = traceTerrainCrack(vec3(crackUv, layer), crackDx, crackDy, travel / size, crack.a);
          crack = textureGrad(terrainLayers, vec3(crackUv, layer), crackDx, crackDy);
        }
      }
      terrainSlope += strength * 4.0 * (crack.rg * 255.0 - 128.0) / 127.0;
      terrainCavity = 1.0 - (1.0 - terrainCavity) * (1.0 - min(0.95, strength * crack.b));
    }`;

function terrainPaintGroups(slices: readonly number[]) {
  const mapped = slices.filter((slice) => slice >= 0);
  return [...new Set(mapped.map((slice) => Math.floor(slice / 3)))];
}

// Each RGB group holds three material heights. Each 744-square field is split
// into nine 248-square interiors with a four-texel apron on every edge.
function terrainHeightFunctions(
  slices: readonly number[],
  hasTurfSoil: boolean,
) {
  const groups = terrainPaintGroups(slices);
  return /* glsl */ `
struct TerrainPaintWeights { vec3 paint[${terrainGroupCount}]; float turfOverlap; float normalizeDepth; };
vec2 terrainDepthAt(vec2 uv, float lod, TerrainPaintWeights w) {
  vec2 page = fract(uv) * 3.0;
  float layer = ${terrainHeightSlice}.0 + floor(page.x) + 3.0 * floor(page.y);
  vec2 localUv = (4.0 + 248.0 * fract(page)) / 256.0;
  float depth = 0.0;
  ${hasTurfSoil ? "vec2 scores = vec2(0.0);" : ""}
  ${groups
    .map((group) => {
      const w = `w.paint[${group}]`;
      return `if (dot(${w}, vec3(1.0)) > 0.0) {
      vec4 heights = textureLod(terrainLayers, vec3(localUv, layer + ${group * 9}.0), lod);
      depth += 0.18 * dot(${w}, 1.0 - heights.rgb);
      ${hasTurfSoil && group < 2 ? `scores.${group === 0 ? "y" : "x"} = heights.a;` : ""}
    }`;
    })
    .join("\n")}
  depth *= w.normalizeDepth;
  float cover = 1.0;
  ${
    hasTurfSoil
      ? `if (w.turfOverlap > 0.0) {
    cover = smoothstep(-3.4, 3.4, dot(scores * 255.0 - 128.0, vec2(w.paint[1].r, w.paint[0].g)) * w.normalizeDepth);
    depth += 0.065 * w.turfOverlap * (1.0 - cover);
  }`
      : ""
  }
  return vec2(depth, cover);
}
float terrainLipSun(vec3 light, vec3 bankNormal, float depth, float strength, vec2 uv,
                    float lod, TerrainPaintWeights weights, float repeatMetres) {
  if (strength <= 0.0 || depth < 0.012) return 1.0;
  vec3 worldLight = light * mat3(viewMatrix);
  float horizontal = length(worldLight.zx);
  if (horizontal < 0.05) return 1.0;
  float climb = dot(light, bankNormal) / max(0.10, dot(bankNormal, viewMatrix[1].xyz) * horizontal);
  if (climb <= 0.0 || climb * 0.10 >= depth - 0.004) return 1.0;
  vec2 along = worldLight.zx / (horizontal * repeatMetres);
  float blocker = 0.0;
  for (int i = 1; i <= 2; ++i) {
    float reach = i == 1 ? 0.10 : 0.26;
    if (climb * reach >= depth - 0.004 || blocker >= 0.044) break;
    float other = terrainDepthAt(uv + along*reach, lod, weights).x;
    blocker = max(blocker, depth - other - climb*reach);
  }
  return 1.0 - 0.78 * strength * smoothstep(0.004, 0.044, blocker);
}`;
}

export function terrainHeightIntersection(
  slices: readonly number[],
  repeatMetres: number,
  hasTurfSoil: boolean,
) {
  // Use the native palette slots, including repeated or reordered materials.
  const weights = Array.from(
    { length: terrainBaseSliceCount },
    (_, s) =>
      slices
        .flatMap((slice, i) => (slice === s ? [`a${i}`] : []))
        .join(" + ") || "0.0",
  );
  const coveredSlices = new Set(slices.filter((slice) => slice >= 0));
  const gainGroups = terrainPaintGroups(slices);
  const paintGroups = gainGroups.map(
    (group) => `reliefWeights.paint[${group}]`,
  );
  const initialWeights = gainGroups.map((group, index) => {
    const channels = weights.slice(group * 3, group * 3 + 3).join(", ");
    return `${paintGroups[index]} = vec3(${channels});`;
  });
  return /* glsl */ `
    const float terrainRepeatMetres = ${repeatMetres.toFixed(4)};
    TerrainPaintWeights reliefWeights;
    ${initialWeights.join("\n    ")}
    float covered = dot(${paintGroups.join(" + ")}, vec3(1.0));
    reliefWeights.normalizeDepth = 1.0 / max(1.0, covered);
    reliefWeights.turfOverlap = ${
      hasTurfSoil
        ? `smoothstep(0.025, 0.18, min(reliefWeights.paint[1].r, reliefWeights.paint[0].g))
      * smoothstep(0.55, 0.95, reliefWeights.paint[1].r + reliefWeights.paint[0].g)`
        : "0.0"
    };
    float uvFootprint = max(length(albedoDx), length(albedoDy));
    float pixelMetres = terrainRepeatMetres * uvFootprint;
    // Height is resolved only through mip two, within the four-texel apron.
    float heightLod = clamp(log2(max(1.0, 744.0 * uvFootprint)), 0.0, 2.0);
    float highRelief = 1.0 - smoothstep(0.10, 0.34, 64.0 * uvFootprint);
    #ifdef FLAT_SHADED
      vec3 bankNormal = normalize(cross(dFdx(vViewPosition), dFdy(vViewPosition)));
    #else
      vec3 bankNormal = normalize(vNormal);
    #endif
    vec2 reliefHit = vec2(0.0, 1.0);
    vec3 reliefOffset = vec3(0.0);
    if (highRelief > 0.0) {
      reliefHit = terrainDepthAt(albedoUv, heightLod, reliefWeights);
      #ifndef TERRAIN_CONTACT_CAPTURE
        vec3 eye = isOrthographic ? vec3(0.0, 0.0, 1.0) : normalize(vViewPosition);
        float facing = dot(eye, bankNormal);
        float maxDepth = 0.18 + 0.065 * reliefWeights.turfOverlap;
        float travel = maxDepth * max(0.0, dot(bankNormal, viewMatrix[1].xyz)) / max(facing, 0.10);
        vec3 ray = -(eye * mat3(viewMatrix)) * min(travel, min(0.40, 4.0 * terrainRepeatMetres / 744.0)) * highRelief * smoothstep(0.045, 0.15, facing) * terrainParallaxStrength;
        if (length(ray.zx) > 0.16 * pixelMetres && reliefHit.x > 0.0) {
          vec2 rayUv = ray.zx / terrainRepeatMetres;
          float prevGap = reliefHit.x;
          // The bounded ray travels at most one height texel per step.
          int steps = int(ceil(4.0 * max(1.0, terrainParallaxStrength)));
          for (int i = 1; i <= steps; ++i) {
            float t = float(i) / float(steps);
            vec2 sampleHit = terrainDepthAt(albedoUv + t*rayUv, heightLod, reliefWeights);
            float gap = sampleHit.x - t*maxDepth;
            if (gap <= 0.0 || i == steps) {
              float fraction = clamp(prevGap / max(prevGap - gap, 1e-6), 0.0, 1.0);
              t = (float(i-1) + fraction) / float(steps);
              reliefOffset = ray*t;
              albedoUv += rayUv*t;
              baseUv = albedoUv / ${TERRAIN_BASE_REPEATS}.0;
              reliefHit = vec2(t*maxDepth, mix(reliefHit.y, sampleHit.y, fraction));
              break;
            }
            prevGap = gap;
            reliefHit = sampleHit;
          }
        }
      #endif
    }
    ${
      coveredSlices.size > 1
        ? `// Raised patches carry more of their source pigment at a painted overlap.
    // Conserve the total mapped coverage, including beside unknown materials.
    vec3 dominant = vec3(0.0);
    ${paintGroups.map((paint) => `dominant = max(dominant, ${paint});`).join("\n    ")}
    if (max(dominant.x, max(dominant.y, dominant.z)) < covered) {
      float rockPaint = ${coveredSlices.has(lightRockSlice) ? `smoothstep(${exposedRockBlend.join(", ")}, reliefWeights.paint[1].g)` : "0.0"};
      float gainSum = 0.0;
      ${gainGroups
        .map(
          (group) => `vec4 paint${group} = textureGrad(terrainLayers,
        vec3(albedoUv, ${terrainProminenceSlice + group}.0), albedoDx, albedoDy);
      // Green indexes mossy dirt in group zero and light rock in group one.
      vec3 gain${group} = mix(paint${group}.rgb * (255.0 / 128.0),
          ${group < 2 ? `vec3(1.0, 1.0 + ${faultPigmentGain} * paint${group}.a, 1.0)` : "vec3(1.0)"}, rockPaint);
      gainSum += dot(reliefWeights.paint[${group}], gain${group});`,
        )
        .join("\n      ")}
      float scale = covered / max(gainSum, 1e-6);
      ${slices.map((slice, i) => (slice < 0 ? "" : `a${i} *= gain${Math.floor(slice / 3)}.${"rgb"[slice % 3]} * scale;`)).join("\n      ")}
    }`
        : ""
    }
    ${
      hasTurfSoil
        ? `float grassPaint = ${weights[mixedGrassSlice]}, soilPaint = ${weights[mossyDirtSlice]};
    float finishBlend = 0.65 * highRelief * reliefWeights.turfOverlap;
    float grassFinish = mix(1.0, (grassPaint + soilPaint) * reliefHit.y / max(grassPaint, 1e-6), finishBlend);
    float soilFinish = mix(1.0, (grassPaint + soilPaint) * (1.0 - reliefHit.y) / max(soilPaint, 1e-6), finishBlend);`
        : ""
    }`;
}

/** Add relief to the existing painted layer blend before Three evaluates the lighting. */
export function applyStockTerrainRelief(
  shader: ShaderSource,
  surfaceSlices: readonly number[],
  squareSize: number,
  hasMissionDetail: boolean,
  hasTurfSoil: boolean,
  physical: boolean,
) {
  const hasHeights = surfaceSlices.some((slice) => slice >= 0);
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    "common",
    `uniform float terrainSurfaceAnisotropy;
     uniform float terrainFineRepeats;
     uniform float terrainDetailStrength;

     uniform float terrainParallaxStrength;
     uniform float terrainCrackStrength;
     uniform vec4 terrainDetailFalloff;
     ${hasHeights ? terrainHeightFunctions(surfaceSlices, hasTurfSoil) : ""}
     ${hasMissionDetail ? traceTerrainCrack : ""}
     ${surfaceSlices.includes(mossyDirtSlice) ? glslMudCoverage : ""}`,
  );
  // Each RG pair is a signed slope. Slopes add linearly across splat
  // transitions and filter toward a flat surface in the distant mips.
  const finishWeights = surfaceSlices.map((slice, i) => {
    if (hasTurfSoil && slice === mixedGrassSlice) return `a${i} * grassFinish`;
    if (hasTurfSoil && slice === mossyDirtSlice) return `a${i} * soilFinish`;
    return `a${i}`;
  });
  const samples = surfaceSlices
    .map((slice, i) =>
      slice < 0
        ? ""
        : `
    if (a${i} > 0.0) {
      vec4 surface = textureGrad(terrainLayers, vec3(albedoUv, ${slice}.0), albedoDx, albedoDy);
      terrainSlope += (1.0 - highRelief) * ${terrainBroadSlopeRange.toFixed(1)} * (64.0 / terrainRepeatMetres) * a${i} * (surface.rg * 255.0 - 128.0) / 127.0;
      terrainCavity += 0.65 * a${i} * broadCavity${Math.floor(slice / 3)}.${"rgb"[slice % 3]};
      float finishWeight = ${finishWeights[i]};
      grainWeights.${terrainGrainChannels[slice]} += finishWeight;
      ${slice === mossyDirtSlice ? `float mud = stockMudCoverage(torqueSRGBToLinear(c${i}));` : ""}
      ${
        physical
          ? `float layerRoughness = ${slice === mossyDirtSlice ? "mix(surface.b, 0.80, mud)" : "surface.b"};
      terrainRoughnessDelta += finishWeight * (layerRoughness - roughness);`
          : ""
      }
      if (fineStrength > 0.0) {
        vec4 grain = textureGrad(terrainLayers, vec3(fineUv, fineOffset + ${slice}.0), fineDx, fineDy);
        float grainWeight = fineStrength * a${i} * ${slice === mossyDirtSlice ? "max(surface.a, 0.85 * mud)" : "surface.a"};
        terrainSlope += grainWeight * (grain.rg * 255.0 - 128.0) / 127.0;
        terrainCavity += grainWeight * grain.b;
        ${
          slice === mossyDirtSlice
            ? `float exposedGrit = min(1.0, fineStrength) * a${i} * mud * grain.a;
        // The grit replaces darker binder within the same patch of earth.
        float meanGrit = textureLod(terrainLayers, vec3(0.5, 0.5, fineOffset + ${slice}.0), 16.0).a;
        diffuseColor.rgb += c${i} * vec3(0.28, 0.23, 0.16) *
          (exposedGrit - min(1.0, fineStrength) * a${i} * mud * meanGrit);
        ${physical ? "terrainRoughnessDelta += 0.25 * exposedGrit;" : ""}`
            : ""
        }
      }
    }`,
    )
    .join("\n");
  const cavitySamples = terrainPaintGroups(surfaceSlices)
    .map(
      (group) =>
        `vec3 broadCavity${group} = textureGrad(terrainLayers, vec3(albedoUv, ${2 * terrainBaseSliceCount + group}.0), albedoDx, albedoDy).rgb;`,
    )
    .join("\n");
  shader.uniforms.terrainFineRepeats = {
    value: Math.max(1, Math.round((squareSize * TERRAIN_SIZE) / 2)),
  };
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    physical ? "roughnessmap_fragment" : "specularmap_fragment",
    `vec2 terrainSlope = vec2(0.0);
    vec3 grainWeights = vec3(0.0);
    ${physical ? "float terrainRoughnessDelta = 0.0;" : ""}
    float terrainCavity = 0.0;
    vec2 fineUv = baseUv * terrainFineRepeats;
    // Take derivatives before the per-pixel branches. Anisotropic sampling
    // and a footprint fade keep the fine relief steady at grazing angles.
    vec2 fineDx = albedoDx * (terrainFineRepeats / ${TERRAIN_BASE_REPEATS}.0);
    vec2 fineDy = albedoDy * (terrainFineRepeats / ${TERRAIN_BASE_REPEATS}.0);
    ivec3 surfaceSize = textureSize(terrainLayers, 0);
    #ifdef TERRAIN_CONTACT_CAPTURE
    // The top-down contact atlas uses the texture's filtered footprint and
    // keeps the resolved detail regardless of the capture camera altitude.
    float fineStrength = terrainDetailStrength;
    #else
    // At a shallow angle the footprint is long in only one direction.
    // Preserve detail across it while the anisotropic sampler can resolve it.
    float major = max(length(fineDx), length(fineDy));
    float minor = abs(fineDx.x * fineDy.y - fineDx.y * fineDy.x) / max(major, 1e-8);
    float footprint = float(surfaceSize.x) * max(minor, major / terrainSurfaceAnisotropy);
    float reach = terrainDetailFalloff.z;
    // Longer reaches admit coarser mip levels before the grazing-angle fade.
    float footprintScale = max(1.0, reach / 40.0);
    float fineStrength = terrainDetailStrength *
      (1.0 - smoothstep(reach * terrainDetailFalloff.w, reach, length(vViewPosition))) *
      (1.0 - smoothstep(2.0, 10.0, footprint / footprintScale));
    #endif
    const float fineOffset = ${terrainBaseSliceCount}.0;
    ${cavitySamples}
    ${samples}
    float terrainWeight = max(0.0001, ${surfaceSlices.map((_, i) => `a${i}`).join(" + ")});
    terrainSlope /= terrainWeight;
    terrainCavity /= terrainWeight;
    ${physical ? "roughnessFactor += terrainRoughnessDelta / terrainWeight;" : ""}`,
  );
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    "normal_fragment_maps",
    `// Project the one-metre pigment swatch in world space. Cliff faces
    // receive the same physical grain size as flat ground. Explicit gradients
    // allow a flat patch to skip the two side projections entirely.
    vec3 grainWorld = cameraPosition - vViewPosition * mat3(viewMatrix);
    vec3 grainDx = dFdx(grainWorld), grainDy = dFdy(grainWorld);
    ${hasHeights ? "grainWorld += reliefOffset;" : ""}
    vec3 worldNormal = nonPerturbedNormal * mat3(viewMatrix);
    float signedGrain = 0.0;
    if (fineStrength > 0.0 && dot(grainWeights, vec3(1.0)) > 0.0) {
      vec3 axes = smoothstep(vec3(0.2), vec3(0.8), abs(worldNormal));
      axes /= dot(axes, vec3(1.0));
      vec3 grain = vec3(0.0);
      ${["zy", "xz", "xy"]
        .map((uv, i) => {
          const axis = "xyz"[i];
          return `if (axes.${axis} > 0.0) grain += axes.${axis} * textureGrad(terrainLayers,
          vec3(grainWorld.${uv}, ${terrainGrainSlice}.0), grainDx.${uv}, grainDy.${uv}).rgb;`;
        })
        .join("\n      ")}
      signedGrain = min(1.0, fineStrength) *
        dot(grain - vec3(128.0 / 255.0), grainWeights / terrainWeight);
      diffuseColor.rgb *= 1.0 + 0.55 * signedGrain;
    }
    // Reconstruct the surface gradient of the same filtered grain (Mikkelsen).
    // Three millimetres span the entire encoded height range in any projection.
    vec3 tangentX = cross(grainDy, worldNormal), tangentY = cross(worldNormal, grainDx);
    float area = dot(grainDx, tangentX);
    vec3 reliefGradient = 0.003 * sign(area) / max(abs(area), 1e-8) *
      (dFdx(signedGrain) * tangentX + dFdy(signedGrain) * tangentY);
    ${
      hasHeights
        ? `// Height is stored as depth below the upper surface, in vertical metres.
    vec3 bankGradient = -max(0.0, worldNormal.y) * sign(area) / max(abs(area), 1e-8) *
      (dFdx(reliefHit.x) * tangentX + dFdy(reliefHit.x) * tangentY);
    reliefGradient += highRelief * bankGradient * min(1.0, 1.35 / max(length(bankGradient), 1e-6));
    float toe = smoothstep(0.0, 0.28, reliefHit.y) * (1.0 - smoothstep(0.28, 0.83, reliefHit.y));
    terrainCavity += 0.23 * highRelief * reliefWeights.turfOverlap * toe;`
        : ""
    }
    // The authored heights add vertically to the hillside H(x,z).
    // Its unit normal is proportional to (-dH/dx, 1, -dH/dz), so adding
    // signed slopes in horizontal metres requires its world-up component.
    // Terrain U runs along world +Z and V along +X on every tile.
    vec3 surfaceGradient = terrainSlope.x * viewMatrix[2].xyz + terrainSlope.y * viewMatrix[0].xyz;
    normal = normalize(normal + terrainNormalStrength * (dot(normal, viewMatrix[1].xyz) * surfaceGradient - mat3(viewMatrix) * reliefGradient));`,
  );
}

export function applyTerrainCompanions(
  shader: ShaderSource,
  slices: readonly TerrainCompanionSlices[],
  physical: boolean,
) {
  const layers = slices.map(({ normal, orm }, i) => {
    const sample = (slice: number) =>
      `textureGrad(terrainLayers, vec3(albedoUv, ${slice}.0), albedoDx, albedoDy).rgb`;
    if (normal === undefined && orm === undefined) return "";
    return `
  if (a${i} > 0.0) {
    ${
      normal === undefined
        ? ""
        : `vec3 layerNormal = ${sample(normal)} * 2.0 - 1.0;
    companionSlope += a${i} * layerNormal.xy / max(0.1, layerNormal.z);`
    }
    ${
      orm === undefined
        ? ""
        : `vec3 layerORM = ${sample(orm)};
    companionCavity += a${i} * (1.0 - layerORM.r);
    ${
      physical
        ? `companionRoughness += a${i} * (layerORM.g - roughness);
    companionMetalness += a${i} * (layerORM.b - metalness);`
        : ""
    }`
    }
  }`;
  });
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    physical ? "roughnessmap_fragment" : "specularmap_fragment",
    `vec2 companionSlope = vec2(0.0);
    float companionCavity = 0.0;
    ${physical ? "float companionRoughness = 0.0; float companionMetalness = 0.0;" : ""}
    ${layers.join("\n")}
    float companionWeight = max(0.0001, ${slices.map((_, i) => `a${i}`).join(" + ")});
    companionCavity /= companionWeight;
    ${physical ? "roughnessFactor += companionRoughness / companionWeight;" : ""}`,
  );
  if (physical)
    shader.fragmentShader = insertAfterChunk(
      shader.fragmentShader,
      "metalnessmap_fragment",
      "metalnessFactor += companionMetalness / companionWeight;",
    );
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    "normal_fragment_maps",
    `// Terrain UV axes follow world +Z and +X. Keep the first
    // tangent in the UV plane on slopes.
    vec3 companionU = normalize(cross(viewMatrix[0].xyz, nonPerturbedNormal));
    vec3 companionV = cross(nonPerturbedNormal, companionU);
    vec2 companionGradient = terrainNormalStrength * companionSlope / companionWeight;
    normal = normalize(normal + companionU * companionGradient.x + companionV * companionGradient.y);`,
  );
}

export function applyTerrainMacroNormal(
  shader: ShaderSource,
  physical: boolean,
) {
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    "common",
    "uniform float terrainMacroNormalTiling; uniform float terrainMacroNormalStrength;",
  );
  injectMacroNormal(
    shader,
    `terrainMacroNormalTiling / ${TERRAIN_MACRO_NORMAL_METRES.toFixed(1)}`,
    "terrainMacroNormalStrength * terrainNormalStrength",
    undefined,
    physical ? "clearcoat_normal_fragment_begin" : "emissivemap_fragment",
  );
}
