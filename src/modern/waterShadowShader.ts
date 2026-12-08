import {
  cloudShadowFragmentPars,
  cloudShadowVertexPars,
} from "./cloudShadowShader";

// The mission has one sun, either a cascaded SunLight or a fixed DirectionalLight.
// Use the same shadow filters and bias as the terrain at the receiver's own height.
export const waterShadowVertexPars = /* glsl */ `
#include <shadowmap_pars_vertex>
${cloudShadowVertexPars}
void projectWaterShadow(vec3 world, float viewDepth, vec3 normalWorld) {
  #if defined(USE_SHADOWMAP) && NUM_SUN_LIGHT_SHADOWS > 0
    vSunShadowWorldPosition = vec4(world, viewDepth);
    vSunShadowWorldNormal = normalWorld;
  #elif defined(USE_SHADOWMAP) && NUM_DIR_LIGHT_SHADOWS > 0
    vDirectionalShadowCoord[0] = directionalShadowMatrix[0] *
        vec4(world + normalWorld * directionalLightShadows[0].shadowNormalBias, 1.0);
  #endif
  #if NUM_SUN_LIGHTS > 0
    projectCloudShadow(world);
  #endif
}
`;

export const waterShadowFragmentPars = /* glsl */ `
#include <shadowmap_pars_fragment>
${cloudShadowFragmentPars}
uniform bool receiveShadow;
uniform float waterSunShare;
float waterSunVisibility() {
  if (!receiveShadow || waterSunShare <= 0.0) return 1.0;
  float visibility = 1.0;
  #if defined(USE_SHADOWMAP) && NUM_SUN_LIGHT_SHADOWS > 0
    visibility = getSunShadow(sunShadowMap[0], sunLightShadows[0], 0);
  #elif defined(USE_SHADOWMAP) && NUM_DIR_LIGHT_SHADOWS > 0
    DirectionalLightShadow sun = directionalLightShadows[0];
    visibility = getShadow(directionalShadowMap[0], sun.shadowMapSize, sun.shadowIntensity,
        sun.shadowBias, sun.shadowRadius, vDirectionalShadowCoord[0]);
  #endif
  #if NUM_SUN_LIGHTS > 0
    visibility *= cloudSunVisibility();
  #endif
  return visibility;
}
`;
