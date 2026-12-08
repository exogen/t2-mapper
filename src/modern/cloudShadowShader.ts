import { insertAfterChunk, type ShaderSource } from "../shaderUtils";
import { cloudShadowUniforms } from "./outdoorAtmosphere";
export const cloudProjectionGlsl = /* glsl */ `
uniform vec3 atmosphereSunDirection;
uniform float cloudShadowRadius, cloudShadowTerrainTop;
vec3 cloudProjection(vec3 receiver) {
  float toBase = cloudShadowTerrainTop - receiver.y;
  vec2 projected = receiver.xz + atmosphereSunDirection.xz * toBase / max(atmosphereSunDirection.y, 0.05);
  return vec3(projected * vec2(2.0, -2.0) / cloudShadowRadius, toBase);
}`;

// xy is wind plus the sun's offset to this layer, z is its height above
// the shared projection plane and w is its current storm coverage.
export const cloudTransmissionGlsl = /* glsl */ `
uniform sampler2D cloudShadowTexture;
uniform bool cloudShadowFlipY;
uniform vec4 cloudShadowLayers[3];
uniform float cloudShadowStrength;
float cloudTransmission(vec3 projected, out vec3 coverage) {
  vec4 a = cloudShadowLayers[0], b = cloudShadowLayers[1], c = cloudShadowLayers[2];
  coverage = vec3(a.w, b.w, c.w) *
    smoothstep(vec3(0.0), vec3(5.0), projected.z + vec3(a.z, b.z, c.z));
  vec3 cloudSamples = vec3(0.0);
  // A single sampler also accommodates the original first painting in alpha.
  if (coverage.x > 0.0) {
    vec2 uv = projected.xy + a.xy;
    if (cloudShadowFlipY) uv.y = 1.0 - uv.y;
    cloudSamples.x = texture2D(cloudShadowTexture, uv).a;
  }
  if (coverage.y > 0.0) cloudSamples.y = texture2D(cloudShadowTexture, projected.xy + b.xy).r;
  if (coverage.z > 0.0) cloudSamples.z = texture2D(cloudShadowTexture, projected.xy + c.xy).g;
  vec3 light = 1.0 - coverage * cloudSamples;
  return light.x * light.y * light.z;
}`;

export const cloudShadowVertexPars = /* glsl */ `
#if NUM_SUN_LIGHTS > 0
${cloudProjectionGlsl}
varying vec3 vCloudProjection;
void projectCloudShadow(vec3 receiver) {
  vCloudProjection = cloudProjection(receiver);
}
#endif`;

export const cloudShadowFragmentPars = /* glsl */ `
#if NUM_SUN_LIGHTS > 0
${cloudTransmissionGlsl}
varying vec3 vCloudProjection;
float cloudSunVisibility() {
  if (cloudShadowStrength <= 0.0) return 1.0;
  vec3 coverage;
  return mix(1.0, cloudTransmission(vCloudProjection, coverage), cloudShadowStrength);
}
#endif`;

/** The visible dome follows the camera. Its shadow plane is fixed above the terrain. */
export function injectCloudShadows(shader: ShaderSource): void {
  Object.assign(shader.uniforms, cloudShadowUniforms);
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "common",
    cloudShadowVertexPars,
  );
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "project_vertex",
    `
#if NUM_SUN_LIGHTS > 0
  projectCloudShadow(cameraPosition + mvPosition.xyz * mat3(viewMatrix));
#endif`,
  );
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    "lights_pars_begin",
    `
${cloudShadowFragmentPars}
#if NUM_SUN_LIGHTS > 0
void getCloudedSunLightInfo(const in SunLight sun, out IncidentLight light) {
  getSunLightInfo(sun, light);
  light.color *= cloudSunVisibility();
}
#define getSunLightInfo getCloudedSunLightInfo
#endif`,
  );
}
