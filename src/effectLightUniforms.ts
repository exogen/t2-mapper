/**
 * Dynamic lights on terrain and interiors, the way Tribes2.exe draws them.
 *
 * Neither surface type sees a GL light. TerrainRender::buildLightArray
 * (FUN_005a8290) and InteriorInstance::renderObject (FUN_00522160) take the
 * LightManager's point lights and, per triangle/surface plane, project a
 * disc: with d the light's distance to the plane and R its radius, planes
 * with d < R get an extra pass textured with `special/lightFalloffMono`
 * spanning the in-plane circle of radius sqrt(R² − d²), vertex colour =
 * light colour, alpha = (R − d)/R, GL_MODULATE, glBlendFunc(SRC_ALPHA, ONE)
 * (terrain: FUN_005a2980 + the pass at the end of FUN_005a62c0; interiors:
 * FUN_00518c10). So the framebuffer, already fogged, gains
 * falloff × colour × (R − d)/R in gamma space, with no N·L term. Lights whose
 * projected radius is under DynamicLightsClipPix fade in up to
 * DynamicLightsFadePix (both renderers, folded into the colour).
 *
 * This module holds the uniforms the light pool fills before every render and the
 * GLSL that reproduces the pass per fragment on the plane the fragment lies
 * in (screen-space derivatives give the same per-plane normal the engine
 * projected onto).
 */
import {
  ClampToEdgeWrapping,
  LinearFilter,
  NoColorSpace,
  type Texture,
} from "three";
import { textureToUrl } from "./loaders";
import {
  insertAfterChunk,
  insertBeforeChunk,
  type ShaderSource,
} from "./shaderUtils";
import { loadBitmapTextureInstance } from "./assets/bitmapTextures";
import type { SceneAssets } from "./assets/sceneAssets";

/** Slots match the light pool size; unused slots carry radius 0. */
export const EFFECT_LIGHT_COUNT = 8;

/** `$pref::*::DynamicLightsClipPix` default: skip lights this small on screen. */
export const DYNAMIC_LIGHTS_CLIP_PIX = 10;
/** `$pref::*::DynamicLightsFadePix` default: full strength from this size up. */
export const DYNAMIC_LIGHTS_FADE_PIX = 20;

export const effectLightUniforms = {
  /** View-space light positions, xyz per slot. */
  effectLightViewPosition: {
    value: new Float32Array(EFFECT_LIGHT_COUNT * 3),
  },
  /** Light colour × pulse, rgb per slot (sRGB values). */
  effectLightColor: { value: new Float32Array(EFFECT_LIGHT_COUNT * 3) },
  /**
   * Screen-size fade per slot (terrain and interiors only; GL lights on
   * shapes are never faded).
   */
  effectLightFade: { value: new Float32Array(EFFECT_LIGHT_COUNT) },
  /** Torque light radius per slot; 0 = slot unused. */
  effectLightRadius: { value: new Float32Array(EFFECT_LIGHT_COUNT) },
  /** Slots that illuminate the surface underneath the fog on baked materials. */
  effectLightFogMask: { value: 0 },
  /** `special/lightFalloffMono`: radial ramp, ~0 at the edge, full at centre. */
  effectLightFalloff: { value: null as Texture | null },
};

/**
 * The engine's screen-size gate (TerrainRender::buildLightArray
 * FUN_005a8290, InteriorInstance::renderObject FUN_00522160): a light whose
 * projected radius is at most ClipPix is skipped, one at FadePix or more is
 * full strength, and in between it fades in linearly.
 */
export function dynamicLightScreenFade(projectedRadiusPixels: number): number {
  if (projectedRadiusPixels <= DYNAMIC_LIGHTS_CLIP_PIX) return 0;
  if (projectedRadiusPixels >= DYNAMIC_LIGHTS_FADE_PIX) return 1;
  return (
    1 -
    (DYNAMIC_LIGHTS_FADE_PIX - projectedRadiusPixels) /
      (DYNAMIC_LIGHTS_FADE_PIX - DYNAMIC_LIGHTS_CLIP_PIX)
  );
}

/** The uniform samples this scene's falloff texture as soon as it is ready. */
export function loadEffectLightFalloff(assets: SceneAssets): Texture {
  const texture = loadBitmapTextureInstance(
    () => [textureToUrl("special/lightFalloffMono")],
    undefined,
    undefined,
    assets,
  );
  // A plain intensity ramp: no colour-space decode, and the edge texel (≈0)
  // is what the engine's clamped texcoords land on beyond the disc.
  texture.colorSpace = NoColorSpace;
  texture.wrapS = ClampToEdgeWrapping;
  texture.wrapT = ClampToEdgeWrapping;
  texture.minFilter = LinearFilter;
  texture.magFilter = LinearFilter;
  texture.generateMipmaps = false;
  return texture;
}

/**
 * Lambert `RE_Direct` stand-in that accumulates nothing, for the point/spot
 * loops of materials that draw dynamic lights with `effectLightsSRGB`
 * instead (see lightsFragmentBeginByType).
 */
export const glslEffectLightIgnoreDirect = `
void RE_Direct_EffectLightIgnore( const in IncidentLight directLight, const in vec3 geometryPosition, const in vec3 geometryNormal, const in vec3 geometryViewDir, const in vec3 geometryClearcoatNormal, const in LambertMaterial material, inout ReflectedLight reflectedLight ) {}
`;

/**
 * Pooled light uniforms shared by the baked and physically lit receivers.
 */
export const glslEffectLightUniforms = `
#define EFFECT_LIGHT_COUNT ${EFFECT_LIGHT_COUNT}
uniform vec3 effectLightViewPosition[EFFECT_LIGHT_COUNT];
uniform vec3 effectLightColor[EFFECT_LIGHT_COUNT];
uniform float effectLightFade[EFFECT_LIGHT_COUNT];
uniform float effectLightRadius[EFFECT_LIGHT_COUNT];
uniform sampler2D effectLightFalloff;
`;

export const glslEffectLightsPars = `
${glslEffectLightUniforms}
uniform int effectLightFogMask;
vec3 effectLightsSRGB(vec3 viewPosition, out vec3 foggedLight) {
  // The engine projects onto each triangle's own plane.
  vec3 planeNormal = normalize(cross(dFdx(viewPosition), dFdy(viewPosition)));
  vec3 sum = vec3(0.0);
  foggedLight = vec3(0.0);
  for (int i = 0; i < EFFECT_LIGHT_COUNT; i++) {
    float radius = effectLightRadius[i];
    if (radius <= 0.0 || effectLightFade[i] <= 0.0) continue;
    vec3 toFragment = viewPosition - effectLightViewPosition[i];
    float alongNormal = dot(planeNormal, toFragment);
    float planeDistance = abs(alongNormal);
    if (planeDistance >= radius) continue;
    float discRadius = sqrt(radius * radius - planeDistance * planeDistance);
    // 0 at the disc centre, 1 at its edge; the texture is radially symmetric,
    // so a diameter of it is the whole falloff.
    float t = length(toFragment - planeNormal * alongNormal) / discRadius;
    if (t >= 1.0) continue;
    float falloff = texture2D(effectLightFalloff, vec2(0.5 + 0.5 * t, 0.5)).r;
    vec3 light = falloff * effectLightColor[i] * effectLightFade[i] * ((radius - planeDistance) / radius);
    if ((effectLightFogMask & (1 << i)) != 0) foggedLight += light;
    else sum += light;
  }
  return sum;
}
`;

/**
 * Sum the projected lights once in display space. Modern lightning lights
 * the surface underneath its fog. The original game lights use their
 * native additive pass over the fogged framebuffer.
 */
export function injectEffectLights(
  shader: Pick<ShaderSource, "uniforms" | "fragmentShader">,
): void {
  Object.assign(shader.uniforms, effectLightUniforms);
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    "lights_lambert_pars_fragment",
    `${glslEffectLightIgnoreDirect}
${glslEffectLightsPars}`,
  );
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    "colorspace_fragment",
    `vec3 foggedLight;
    vec3 overlayLight = effectLightsSRGB(-vViewPosition, foggedLight);
    gl_FragColor.rgb += foggedLight;`,
  );
  shader.fragmentShader = insertBeforeChunk(
    shader.fragmentShader,
    "premultiplied_alpha_fragment",
    "gl_FragColor.rgb = min(gl_FragColor.rgb + overlayLight, 1.0);",
  );
}

/** Evaluate the same transient light registry through the material's native
 * BRDF. The caller supplies glslColorSpace and glslEffectLightUniforms. */
export const glslSurfaceEffectLights = /* glsl */ `
      #if defined(STANDARD) && NUM_DIR_LIGHTS + NUM_POINT_LIGHTS + NUM_SPOT_LIGHTS + NUM_SUN_LIGHTS == 0
        material.multiScatteringCompensation = vec3(1.0);
      #endif
      for (int i = 0; i < EFFECT_LIGHT_COUNT; i++) {
        float radius = effectLightRadius[i];
        if (radius <= 0.0 || effectLightFade[i] <= 0.0) continue;
        vec3 offset = effectLightViewPosition[i] - geometryPosition;
        float distanceSq = dot(offset, offset);
        float range = distanceSq / (radius * radius);
        if (range >= 1.0) continue;
        // The registry gives us a visible radius and color, in lieu of candela.
        float attenuation = pow2(1.0 - pow2(range)) / max(1.0, distanceSq);
        directLight.direction = offset * inversesqrt(max(distanceSq, 1e-6));
        directLight.color = torqueSRGBToLinear(effectLightColor[i]) * effectLightFade[i]
          * attenuation * max(1.0, radius * radius / 16.0);
        directLight.visible = true;
        RE_Direct(directLight, geometryPosition, geometryNormal, geometryViewDir,
          geometryClearcoatNormal, material, reflectedLight);
      }
`;
