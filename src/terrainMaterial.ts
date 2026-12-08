export type TerrainReliefShader = typeof import("./modern/terrainReliefShader");
/**
 * Both terrain materials use the native painted blend weights. The classic
 * Lambert path multiplies the stock color by the baked sun and ambient light
 * in gamma space (terrLighting.cc and blender.cc). The modern Standard path
 * shades the surface in linear light with the mission sun, sky and local lights.
 */

import { MathUtils, Vector2, type Texture, type Vector4 } from "three";
import { terrainMapViews } from "./graphicsSettings";
import {
  mixedGrassSlice,
  mossyDirtSlice,
  terrainSurfaceLayerCount,
  type TerrainCompanionSlices,
} from "./modern/terrainSurfaceLayout";
import {
  injectEffectLights,
  effectLightUniforms,
  glslEffectLightUniforms,
  glslSurfaceEffectLights,
} from "./effectLightUniforms";
import { globalSunUniforms } from "./globalSunUniforms";
import { lightsFragmentBeginByType } from "./lightsChunk";
import {
  glslColorSpace,
  glslDebugGrid,
  insertAfterChunk,
  insertBeforeChunk,
  replaceChunk,
  type ShaderSource,
} from "./shaderUtils";
import { TERRAIN_SIZE, TERRAIN_BASE_REPEATS } from "./terrain";

/** TerrainRender::renderBlock (Tribes2.exe 0x5a62c0): texels per world unit. */
export const TERRAIN_DETAIL_TEXELS_PER_UNIT = 62;

// Calibrated on DirtMossy's brown hollows, olive crust and green moss.
// Both consumers read unlit, linear albedo at the stock base UV.
const mudTone = [0.022, 0.075] as const;
const mossTint = [0.025, 0.19] as const;
// Light rock and soil both carry fine painted faults. Restore the original
// splat weights as exposed rock enters the blend so neither loses its ink.
export const exposedRockBlend = [0.025, 0.32] as const;
export const faultPigmentGain = 0.9;
export function stockMudCoverage(r: number, g: number, b: number) {
  const dark =
    1 - MathUtils.smoothstep(0.2126 * r + 0.7152 * g + 0.0722 * b, ...mudTone);
  const moss = MathUtils.smoothstep((g - r) / (g + r + 0.008), ...mossTint);
  return dark * (1 - moss);
}

export const glslMudCoverage = `
float stockMudCoverage(vec3 c) {
  float dark = 1.0-smoothstep(${mudTone.join(",")}, dot(c,vec3(0.2126,0.7152,0.0722)));
  float moss = smoothstep(${mossTint.join(",")}, (c.g-c.r)/(c.g+c.r+0.008));
  return dark*(1.0-moss);
}`;

// A little unmodulated reflectance keeps dark detail tiles from blowing
// out highlights when normalised against their average.
export const terrainDetailPedestal = 0.18;

export function createTerrainDetail(squareSize: number) {
  const uniforms = {
    detailTexture: { value: null as Texture | null },
    detailTiling: { value: new Vector2(1, 1) },
    detailEnabled: { value: false },
    detailSurfaceSlice: { value: -1 },
  };
  const texelsPerTile =
    squareSize * TERRAIN_SIZE * TERRAIN_DETAIL_TEXELS_PER_UNIT;
  return {
    uniforms,
    setTexture(texture: Texture | null, surfaceSlice = -1) {
      const image = texture?.image as
        { width: number; height: number } | undefined;
      uniforms.detailTexture.value = texture;
      uniforms.detailEnabled.value = !!image?.width && !!image.height;
      uniforms.detailSurfaceSlice.value = uniforms.detailEnabled.value
        ? surfaceSlice
        : -1;
      if (image?.width && image.height)
        uniforms.detailTiling.value.set(
          texelsPerTile / image.width,
          texelsPerTile / image.height,
        );
    },
  };
}

export type TerrainDetailUniforms = ReturnType<
  typeof createTerrainDetail
>["uniforms"];

/** Linear RGB irradiance over a bounded part of the primary terrain block. */
export type TerrainFixtureLightmapUniforms = {
  terrainFixtureMap: { value: Texture };
  /** World XZ minimum followed by the reciprocal world XZ size. */
  terrainFixtureBounds: { value: Vector4 };
  terrainFixtureGain: { value: number };
};

function bindFixtureLightmap(
  shader: ShaderSource,
  uniforms: TerrainFixtureLightmapUniforms,
) {
  Object.assign(shader.uniforms, uniforms);
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "common",
    `uniform vec4 terrainFixtureBounds;
varying vec2 vTerrainFixtureUv;`,
  );
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "worldpos_vertex",
    `vec2 terrainFixtureWorld = (modelMatrix * vec4(transformed, 1.0)).xz;
vTerrainFixtureUv = (terrainFixtureWorld - terrainFixtureBounds.xy) * terrainFixtureBounds.zw;`,
  );
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    "common",
    `uniform sampler2D terrainFixtureMap;
uniform float terrainFixtureGain;
varying vec2 vTerrainFixtureUv;

vec3 terrainFixtureLight() {
  if (terrainFixtureGain <= 0.0 ||
      any(lessThan(vTerrainFixtureUv, vec2(0.0))) ||
      any(greaterThan(vTerrainFixtureUv, vec2(1.0)))) return vec3(0.0);
  return terrainFixtureGain * textureLod(terrainFixtureMap, vTerrainFixtureUv, 0.0).rgb;
}`,
  );
}

export function updateTerrainTextureShader({
  shader,
  baseTextures,
  hasHoles,
  hasMacroNormal,
  squareSize,
  detailViewportHeight,
  detail,
  lightmap = null,
  fixtureLightmap,
  physical = false,
  surfaceSlices,
  companionSlices,
  relief,
}: {
  shader: ShaderSource;
  baseTextures: Texture[];
  hasHoles: boolean;
  hasMacroNormal: boolean;
  squareSize: number;
  detailViewportHeight: { value: number };
  detail?: TerrainDetailUniforms;
  lightmap?: Texture | null;
  fixtureLightmap?: TerrainFixtureLightmapUniforms;
  physical?: boolean;
  surfaceSlices?: readonly number[];
  companionSlices?: readonly TerrainCompanionSlices[];
  relief?: TerrainReliefShader;
}) {
  // Add global sun uniform (shared reference - value updates automatically)
  shader.uniforms.sunLightPointsDown = globalSunUniforms.sunLightPointsDown;
  const layerCount = baseTextures.length;
  const grass = surfaceSlices?.indexOf(mixedGrassSlice) ?? -1;
  const soil = surfaceSlices?.indexOf(mossyDirtSlice) ?? -1;
  const hasHeights =
    surfaceSlices !== undefined && surfaceSlices.some((slice) => slice >= 0);
  const hasTurfSoil = grass >= 0 && soil >= 0;
  const showSurface =
    physical || surfaceSlices || companionSlices || hasMacroNormal;
  const adjustDetailFalloff = physical || surfaceSlices !== undefined;
  const cavity = [
    surfaceSlices ? "terrainCavity" : "",
    companionSlices ? "companionCavity" : "",
  ]
    .filter(Boolean)
    .join(" + ");
  const visibility = cavity ? `1.0 - saturate(${cavity})` : "1.0";

  baseTextures.forEach((tex, i) => {
    shader.uniforms[`albedo${i}`] = { value: tex };
  });

  // Without relief the array contains just paint. With relief the same
  // masks follow the authored pages. Explicit LOD 0 keeps native bilinear weights.
  const firstMask = surfaceSlices ? terrainSurfaceLayerCount : 0;
  const packedMaskCount = Math.ceil(layerCount / 3);

  // Add lightmap uniform for smooth per-pixel terrain lighting
  if (lightmap) {
    shader.uniforms.terrainLightmap = { value: lightmap };
  }

  if (detail) {
    Object.assign(shader.uniforms, detail);
    shader.uniforms.terrainSquareSize = { value: squareSize };
    shader.uniforms.detailViewportHeight = detailViewportHeight;
    shader.vertexShader = insertAfterChunk(
      shader.vertexShader,
      "common",
      `uniform float terrainSquareSize;
uniform float detailViewportHeight;
${adjustDetailFalloff ? "uniform vec4 terrainDetailFalloff;" : ""}
varying float vTerrainDetailFade;
#ifdef USE_FOG
  uniform float fogNear;
  uniform float fogFar;
  uniform bool fogEnabled;
  uniform float fogDistanceScale;
  uniform float cameraHeight;
  uniform vec4 fogVolumeData[3];
#endif`,
    );
    shader.vertexShader = insertAfterChunk(
      shader.vertexShader,
      "worldpos_vertex",
      `#ifdef TERRAIN_CONTACT_CAPTURE
vTerrainDetailFade = 1.0;
#else
// dglProjectRadius(1, 1) uses the physical viewport and projection scale.
float detailDistance = terrainSquareSize * detailViewportHeight * projectionMatrix[1][1] / 128.0
  - floor(terrainSquareSize / 2.0);
${adjustDetailFalloff ? "detailDistance *= terrainDetailFalloff.x;" : ""}
float detailVertexDistance = length(mvPosition.xyz);
float detailFade = detailDistance > 0.0
  ? clamp((1.0 - detailVertexDistance / detailDistance)${adjustDetailFalloff ? " / (1.0 - terrainDetailFalloff.y)" : ""}, 0.0, 1.0) : 0.0;
#ifdef USE_FOG
  if (fogEnabled) {
    vec4 detailWorldPosition = vec4(transformed, 1.0);
    #ifdef USE_INSTANCING
      detailWorldPosition = instanceMatrix * detailWorldPosition;
    #endif
    float height = (modelMatrix * detailWorldPosition).y;
    float dist = detailVertexDistance / fogDistanceScale;
    float haze = dist >= fogFar ? 1.0 : 0.0;
    if (dist > fogNear && dist < fogFar) {
      float f = (dist - fogNear) / (fogFar - fogNear) - 1.0;
      haze = 1.0 - f * f;
    }
    float deltaHeight = abs(height - cameraHeight);
    for (int i = 0; i < 3; i++) {
      vec4 vol = fogVolumeData[i];
      if (deltaHeight > 0.01) {
        float overlap = max(0.0, min(max(height, cameraHeight), vol.z)
          - max(min(height, cameraHeight), vol.y));
        haze += dist * overlap / deltaHeight * vol.x;
      } else if (cameraHeight >= vol.y && cameraHeight <= vol.z) {
        haze += dist * vol.x;
      }
    }
    detailFade *= 1.0 - min(haze, 1.0);
  }
#endif
// The original detail pass interpolates a byte-valued vertex color.
vTerrainDetailFade = floor(detailFade * 255.0 + 0.5) / 255.0;
#endif`,
    );
    if (!physical)
      shader.fragmentShader = insertBeforeChunk(
        shader.fragmentShader,
        "premultiplied_alpha_fragment",
        `// The engine draws detail AFTER fog with DST_COLOR, ONE_MINUS_SRC_ALPHA.
if (detailEnabled) {
  vec4 terrainDetail = ${surfaceSlices ? "textureGrad(detailTexture, crackUv, crackDx, crackDy)" : "texture2D(detailTexture, vTerrainUv * detailTiling)"};
  gl_FragColor.rgb *= terrainDetail.rgb * vTerrainDetailFade
    + vec3(1.0 - terrainDetail.a * vTerrainDetailFade);
}`,
      );
  }

  // Provide terrain UVs without setting MeshLambertMaterial.map (which would
  // allocate a texture unit for an unused `map` sampler). The geometry's UV
  // attribute maps [0,1] across each terrain tile.
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "common",
    "varying vec2 vTerrainUv;",
  );
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "uv_vertex",
    "vTerrainUv = uv;",
  );

  // Declare our uniforms and color space functions at the top of the fragment shader
  shader.fragmentShader =
    `
varying vec2 vTerrainUv;
${Array.from({ length: layerCount }, (_, i) => `uniform sampler2D albedo${i};`).join("\n")}
uniform highp sampler2DArray terrainLayers;
${showSurface ? "uniform float terrainNormalStrength;" : ""}
${lightmap ? "uniform sampler2D terrainLightmap;" : ""}
uniform bool sunLightPointsDown;
uniform int terrainMapView;
${
  detail
    ? `uniform sampler2D detailTexture;
uniform vec2 detailTiling;
uniform bool detailEnabled;
uniform float detailSurfaceSlice;
varying float vTerrainDetailFade;`
    : ""
}

${glslColorSpace}
${glslDebugGrid}

` + shader.fragmentShader;

  if (hasHoles) {
    shader.fragmentShader = insertAfterChunk(
      shader.fragmentShader,
      "clipping_planes_fragment",
      `  // Early discard for invisible areas (before fog/lighting)
  ivec2 size = textureSize(terrainLayers, 0).xy;
  ivec2 cell = clamp(ivec2(floor(vTerrainUv * vec2(size))), ivec2(0), size - 1);
  float visibility = texelFetch(terrainLayers, ivec3(cell, ${firstMask}), 0).a;
  if (visibility < 0.5) {
    discard;
  }
  `,
    );
  }

  // Replace the default map sampling block with our layered blend.
  // vTerrainUv is computed from the geometry's UV attribute in the vertex shader.
  shader.fragmentShader = replaceChunk(
    shader.fragmentShader,
    "map_fragment",
    `
  vec2 baseUv = vTerrainUv;
  vec2 albedoUv = baseUv * ${TERRAIN_BASE_REPEATS}.0;
  // Neighboring fragments can use different layers. Take gradients before branching.
  vec2 albedoDx = dFdx(albedoUv), albedoDy = dFdy(albedoUv);
  // Torque's alpha values live at the grid corners; the sampler addresses texel centers.
  vec2 alphaUv = baseUv + vec2(0.5 / ${TERRAIN_SIZE}.0);
  ${Array.from({ length: packedMaskCount }, (_, i) => `vec3 maskRGB${i} = textureLod(terrainLayers, vec3(alphaUv, ${firstMask + i}.0), 0.0).rgb;`).join("\n")}

  // Torque's additive weights also govern the stock surface relief below.
  vec3 blended = vec3(0.0);
  ${baseTextures
    .map(
      (_, i) => `float a${i} = maskRGB${Math.floor(i / 3)}.${"rgb"[i % 3]};
    vec3 c${i} = vec3(0.0);`,
    )
    .join("\n")}
  ${hasHeights && relief ? relief.terrainHeightIntersection(surfaceSlices, (squareSize * TERRAIN_SIZE) / TERRAIN_BASE_REPEATS, hasTurfSoil) : ""}
  ${baseTextures
    .map(
      (
        _,
        i,
      ) => `if (a${i} > 0.0) c${i} = textureGrad(albedo${i}, albedoUv, albedoDx, albedoDy).rgb;
    blended += c${i} * a${i};`,
    )
    .join("\n")}

  diffuseColor.rgb = blended;
`,
  );

  // Add debug grid overlay AFTER opaque_fragment sets gl_FragColor
  // Uses #if so material.defines.DEBUG_MODE (0 or 1) can trigger recompilation
  shader.fragmentShader = insertBeforeChunk(
    shader.fragmentShader,
    "tonemapping_fragment",
    `#if DEBUG_MODE
  // Debug mode: overlay green grid matching terrain grid squares (256x256)
  float gridIntensity = torqueDebugGrid(vTerrainUv, 256.0, 1.5);
  vec3 gridColor = vec3(0.0, 0.8, 0.4); // Green
  gl_FragColor.rgb = mix(gl_FragColor.rgb, gridColor, gridIntensity * 0.1);
#endif
`,
  );

  // Show data values after the display transforms. Contact captures still
  // sample shaded ground while the viewer is inspecting a map.
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    "dithering_fragment",
    `#ifndef TERRAIN_CONTACT_CAPTURE
    if (terrainMapView == ${terrainMapViews.albedo.id}) gl_FragColor.rgb = blended;
    if (terrainMapView == ${terrainMapViews.detail.id}) gl_FragColor.rgb = ${detail ? "texture2D(detailTexture, vTerrainUv * detailTiling).rgb" : "vec3(0.5)"};
    ${
      showSurface
        ? `
    if (terrainMapView == ${terrainMapViews.normal.id} || terrainMapView == ${terrainMapViews.macroNormal.id}) {
      vec3 base = normalize(nonPerturbedNormal * mat3(viewMatrix));
      vec3 axis = abs(base.x) < 0.999 ? vec3(1.,0.,0.) : vec3(0.,1.,0.);
      vec3 u = normalize(cross(axis, base));
      vec3 n = (terrainMapView == ${terrainMapViews.macroNormal.id} ? ${hasMacroNormal ? "macroNormal" : "nonPerturbedNormal"} : normal) * mat3(viewMatrix);
      gl_FragColor.rgb = 0.5 + 0.5 * vec3(dot(n, u), dot(n, cross(base, u)), dot(n, base));
    }
    if (terrainMapView == ${terrainMapViews.height.id}) gl_FragColor.rgb = vec3(${hasHeights ? "1.0 - terrainDepthAt(albedoUv, heightLod, reliefWeights).x / (0.18 + 0.065 * reliefWeights.turfOverlap)" : "1.0"});
    ${physical ? `if (terrainMapView == ${terrainMapViews.roughness.id}) gl_FragColor.rgb = vec3(material.roughness);` : ""}
    if (terrainMapView == ${terrainMapViews.occlusion.id}) gl_FragColor.rgb = vec3(${visibility});
    if (terrainMapView == ${terrainMapViews.crack.id}) gl_FragColor.rgb = vec3(${surfaceSlices && detail ? "detailSurfaceSlice >= 0.0 ? textureGrad(terrainLayers, vec3(crackUv, detailSurfaceSlice), crackDx, crackDy).a : 0.0" : "0.0"});
    `
        : ""
    }
    #endif`,
  );

  if (hasMacroNormal) relief?.applyTerrainMacroNormal(shader, physical);
  if (surfaceSlices)
    relief?.applyStockTerrainRelief(
      shader,
      surfaceSlices,
      squareSize,
      !!detail,
      hasTurfSoil,
      physical,
    );
  if (companionSlices)
    relief?.applyTerrainCompanions(shader, companionSlices, physical);
  if (detail && (physical || surfaceSlices))
    shader.fragmentShader = insertAfterChunk(
      shader.fragmentShader,
      "normal_fragment_begin",
      `vec2 crackUv = baseUv * detailTiling;
  vec2 crackDx = albedoDx * (detailTiling / ${TERRAIN_BASE_REPEATS}.0);
  vec2 crackDy = albedoDy * (detailTiling / ${TERRAIN_BASE_REPEATS}.0);
  if (detailEnabled && vTerrainDetailFade > 0.0) {
    ${surfaceSlices ? `if (detailSurfaceSlice >= 0.0) { ${relief?.stockCrackRelief ?? ""} }` : ""}
    ${
      physical
        ? `
    vec4 paint = textureGrad(detailTexture, crackUv, crackDx, crackDy);
    // The last mip contains the resolved texture's average RGB and alpha.
    // A full repeat has unit mean gain at every fade, including on HD art.
    vec4 meanPaint = textureLod(detailTexture, vec2(0.5), 16.0);
    vec3 meanGain = 1.0 + meanPaint.rgb - meanPaint.a;
    vec3 contrast = ((1.0 + paint.rgb - paint.a) - meanGain) / (meanGain + ${terrainDetailPedestal});
    diffuseColor.rgb *= 1.0 + vTerrainDetailFade * contrast;`
        : ""
    }
  }`,
    );
  if (physical) {
    if (fixtureLightmap) bindFixtureLightmap(shader, fixtureLightmap);
    if (cavity)
      shader.fragmentShader = insertAfterChunk(
        shader.fragmentShader,
        "aomap_fragment",
        `float terrainVisibility = ${visibility};
     reflectedLight.indirectDiffuse *= terrainVisibility;
     #ifdef USE_ENVMAP
       reflectedLight.indirectSpecular *= computeSpecularOcclusion(
         saturate(dot(geometryNormal, geometryViewDir)), terrainVisibility, material.roughness);
     #endif`,
      );
    // Reconstruct the authored colour, including its detail contrast, before
    // converting once for Three's linear-light BRDF and weather response.
    shader.fragmentShader = insertBeforeChunk(
      shader.fragmentShader,
      "emissivemap_fragment",
      "diffuseColor.rgb = torqueSRGBToLinear(max(diffuseColor.rgb, vec3(0.0)));",
    );
    shader.fragmentShader = insertAfterChunk(
      shader.fragmentShader,
      "lights_physical_fragment",
      `// Rough turf and soil have a smaller coherent reflection than damp stone.
      float terrainReflection = mix(0.64, 0.18, smoothstep(0.54, 0.90, material.roughness));
      ${
        surfaceSlices
          ? `// A grass mat scatters most of the grazing light between fibres.
      // A minority of damp soil in the blend should not glaze the entire mat.
      terrainReflection *= 1.0 - 0.74 * saturate(grainWeights.r / terrainWeight);`
          : ""
      }
      material.specularColor *= terrainReflection;
      material.specularColorBlended = material.specularColor;
      material.specularF90 *= terrainReflection;`,
    );
    Object.assign(shader.uniforms, effectLightUniforms);
    shader.fragmentShader = insertAfterChunk(
      shader.fragmentShader,
      "common",
      glslEffectLightUniforms,
    );
    shader.fragmentShader = insertAfterChunk(
      shader.fragmentShader,
      "lights_fragment_begin",
      `${glslSurfaceEffectLights}${
        fixtureLightmap
          ? "\nreflectedLight.directDiffuse += terrainFixtureLight() * diffuseColor.rgb;"
          : ""
      }`,
    );
    const sunLights = lightsFragmentBeginByType({
      directional: hasHeights ? "terrainLitSun" : undefined,
      groundReceiver: true,
    });
    shader.fragmentShader = replaceChunk(
      shader.fragmentShader,
      "lights_fragment_begin",
      hasHeights
        ? `
#define terrainLitSun(light, p, n, v, coat, mat, result) { light.color *= terrainLipSun(light.direction, bankNormal, reliefHit.x, highRelief, albedoUv, heightLod, reliefWeights, terrainRepeatMetres); RE_Direct(light, p, n, v, coat, mat, result); }
${sunLights}
#undef terrainLitSun`
        : sunLights,
    );
    return;
  }

  // Dynamic lights (flags, packs, projectiles) are the engine's projected
  // falloff-disc pass, added after fog; Three's point/spot loops are diverted
  // to a no-op so they never accumulate.
  injectEffectLights(shader);

  // The directional loop is diverted to a no-op: the ground's sun lighting,
  // self-shadowing and building shadows all come from the baked lightmap
  // (terrainLightmap.ts), so there is no runtime shadow to sample.
  if (lightmap) {
    shader.fragmentShader = replaceChunk(
      shader.fragmentShader,
      "lights_fragment_begin",
      `${lightsFragmentBeginByType({
        directional: "RE_Direct_EffectLightIgnore",
        punctual: "RE_Direct_EffectLightIgnore",
      })}
// Clear indirect diffuse - we'll compute ambient in gamma space
#if defined( RE_IndirectDiffuse )
  irradiance = vec3(0.0);
#endif
`,
    );

    shader.fragmentShader = insertAfterChunk(
      shader.fragmentShader,
      "lights_fragment_end",
      `  // Clear Three.js lighting - we compute sun/ambient in gamma space
  reflectedLight.directDiffuse = vec3(0.0);
  reflectedLight.indirectDiffuse = vec3(0.0);
`,
    );
  } else {
    shader.fragmentShader = replaceChunk(
      shader.fragmentShader,
      "lights_fragment_begin",
      lightsFragmentBeginByType({ punctual: "RE_Direct_EffectLightIgnore" }),
    );
  }

  // Replace opaque_fragment with Torque-style gamma-space calculation
  shader.fragmentShader = insertBeforeChunk(
    shader.fragmentShader,
    "opaque_fragment",
    `// Torque-style terrain lighting: output = clamp(lighting × texture, 0, 1) in sRGB space
{
  // Terrain samplers preserve stored color values through blending/filtering.
  vec3 textureSRGB = diffuseColor.rgb;

  ${
    lightmap
      ? `
  // The bake samples texel i at (i + 0.5) texel widths from the block
  // origin, which is exactly where GL puts that texel's centre, so the
  // geometry UV addresses it directly. A half-texel nudge here would slide
  // the whole lightmap off the ground by half a texel — invisible when this
  // texture held only a smooth NdotL, but not now that shadow edges are
  // baked into it.
  float lightmapNdotL = texture2D(terrainLightmap, vTerrainUv).r;

  // Get sun and ambient colors from Three.js lights (these ARE sRGB values from mission file)
  // Three.js interprets them as linear, but the numerical values are preserved
  #if ( NUM_DIR_LIGHTS > 0 )
    vec3 sunColorSRGB = directionalLights[0].color;
    ${
      showSurface
        ? `// Scale the already-shadowed bake by the local change in incidence.
    // Keep the correction bounded on surfaces grazing the sun.
    vec3 lightDir = directionalLights[0].direction;
    float coarseIncidence = max(0.0, dot(nonPerturbedNormal, lightDir));
    float reliefIncidence = max(0.0, dot(normal, lightDir));
    float reliefSun = clamp(1.0 + (reliefIncidence - coarseIncidence) / max(0.25, coarseIncidence), 0.0, 2.0);
    lightmapNdotL = min(1.0, reliefSun * lightmapNdotL);`
        : ""
    }
  #else
    vec3 sunColorSRGB = vec3(0.7);
  #endif
  vec3 ambientColorSRGB = ambientLightColor${cavity ? ` * (${visibility})` : ""};

  // Torque formula (terrLighting.cc:471-483):
  // lighting = ambient + NdotL * shadowFactor * sunColor
  // Clamp lighting to [0,1] before multiplying by texture
  vec3 lightingSRGB = clamp(ambientColorSRGB + lightmapNdotL * sunColorSRGB, 0.0, 1.0);
  `
      : `
  // No lightmap - use simple ambient lighting
  vec3 lightingSRGB = ambientLightColor;
  `
  }

  // Torque formula: output = clamp(lighting × texture, 0, 1) in sRGB/gamma space
  vec3 resultSRGB = clamp(lightingSRGB * textureSRGB, 0.0, 1.0);

  // Convert back to linear for Three.js output pipeline
  outgoingLight = torqueSRGBToLinear(resultSRGB) + totalEmissiveRadiance;
}`,
  );
}
