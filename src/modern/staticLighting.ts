import type { MeshLambertMaterial } from "three";
import {
  effectLightUniforms,
  glslEffectLightUniforms,
  glslSurfaceEffectLights,
} from "../effectLightUniforms";
import { injectCustomFog } from "../fogShader";
import { globalFogUniforms } from "../globalFogUniforms";
import { lightsFragmentBeginByType } from "../lightsChunk";
import {
  glslColorSpace,
  insertAfterChunk,
  insertBeforeChunk,
  replaceChunk,
  type ShaderSource,
} from "../shaderUtils";
import type { ShapeLightUniforms } from "../shapeLighting";

/** Outdoors uses the actual scene lights and sky. An indoor DTS has no lightmap UVs:
 * its probed DIF floor supplies diffuse irradiance, just as an indoor DIF uses its atlas. */
export function injectStaticLighting(
  shader: ShaderSource,
  probe: ShapeLightUniforms,
  directional?: string,
) {
  injectCustomFog(shader, globalFogUniforms);
  Object.assign(shader.uniforms, effectLightUniforms, probe);
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    "common",
    glslColorSpace +
      glslEffectLightUniforms +
      "\nuniform int shapeLightMode; uniform vec3 shapeLightColor;",
  );
  shader.fragmentShader = replaceChunk(
    shader.fragmentShader,
    "lights_fragment_begin",
    lightsFragmentBeginByType({ directional }) +
      `
    if (shapeLightMode == 1) {
      reflectedLight.directDiffuse = vec3(0.0);
      reflectedLight.directSpecular = vec3(0.0);
    }
    ` +
      glslSurfaceEffectLights,
  );
  shader.fragmentShader = insertBeforeChunk(
    shader.fragmentShader,
    "lights_fragment_end",
    `
    if (shapeLightMode == 1) {
      irradiance = PI * torqueSRGBToLinear(shapeLightColor);
      iblIrradiance = vec3(0.0);
      radiance = vec3(0.0);
    } else {
      // The uniform part of the mission sky sees one open hemisphere. The
      // other hemisphere supplies a weaker ground bounce. The cubemap
      // already carries its own directional diffuse and specular response.
      float skyFraction = 0.5 + 0.5 * dot(normal, viewMatrix[1].xyz);
      irradiance *= mix(0.22, 1.0, skyFraction);
    }`,
  );
}

export function staticMaterialParameters(source: MeshLambertMaterial) {
  return {
    name: source.name,
    color: source.color,
    map: source.map,
    emissive: source.emissive,
    emissiveIntensity: source.emissiveIntensity,
    emissiveMap: source.emissiveMap,
    vertexColors: source.vertexColors,
    side: source.side,
    transparent: source.transparent,
    blending: source.blending,
    opacity: source.opacity,
    alphaMap: source.alphaMap,
    alphaTest: source.alphaTest,
    depthTest: source.depthTest,
    depthWrite: source.depthWrite,
    polygonOffset: source.polygonOffset,
    polygonOffsetFactor: source.polygonOffsetFactor,
    polygonOffsetUnits: source.polygonOffsetUnits,
    fog: source.fog,
  };
}
