import {
  insertAfterChunk,
  insertBeforeChunk,
  type ShaderSource,
} from "../shaderUtils";

/** Add broad world-space slopes to the painted tangent-space detail. */
export function injectMacroNormal(
  shader: ShaderSource,
  frequency: string,
  strength: string,
  projection?: { normal: string; resolution: number },
  beforeChunk = "clearcoat_normal_fragment_begin",
) {
  // A prop borrowing the full terrain scan sees the same broad frequencies
  // as its compact image. Include the pixel footprint at oblique distances.
  const sample = projection
    ? `float size = float(textureSize(terrainMacroNormalMap, 0).x);
       float footprint = max(1.0 / ${projection.resolution.toFixed(1)}, max(length(dx), length(dy)));
       vec3 n = textureLod(terrainMacroNormalMap, uv, log2(max(1.0, size * footprint))).rgb * 2.0 - 1.0;`
    : "vec3 n = textureGrad(terrainMacroNormalMap, uv, dx, dy).rgb * 2.0 - 1.0;";
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    "common",
    `
uniform sampler2D terrainMacroNormalMap;
vec2 terrainMacroSlope(vec2 uv, vec2 dx, vec2 dy) {
  ${sample}
  return n.xy / max(n.z, 0.1);
}`,
  );
  shader.fragmentShader = insertBeforeChunk(
    shader.fragmentShader,
    beforeChunk,
    `
    // Scale the world projection before taking its mip gradients on all axes.
    vec3 macroUv = (cameraPosition - vViewPosition * mat3(viewMatrix))
      * (${frequency});
    vec3 macroDx = dFdx(macroUv), macroDy = dFdy(macroUv);
    vec3 macroBase = nonPerturbedNormal * mat3(viewMatrix);
    vec3 axes = smoothstep(vec3(0.18), vec3(0.85), abs(${projection?.normal ?? "macroBase"}));
    axes /= dot(axes, vec3(1.0));
    vec3 slope = vec3(0.0);
    if (axes.x > 0.0) slope.zy += axes.x * terrainMacroSlope(macroUv.zy, macroDx.zy, macroDy.zy);
    if (axes.y > 0.0) slope.zx += axes.y * terrainMacroSlope(macroUv.zx, macroDx.zx, macroDy.zx);
    if (axes.z > 0.0) slope.xy += axes.z * terrainMacroSlope(macroUv.xy, macroDx.xy, macroDy.xy);
    // Project the three gradients onto the actual hillside. Accumulate the
    // new slope with the detailed normal's slope relative to that same plane.
    vec3 tilt = mat3(viewMatrix) * (slope - macroBase * dot(slope, macroBase))
      * (${strength});
    vec3 macroNormal = normalize(nonPerturbedNormal + tilt);
    normal = normalize(normal + tilt * max(dot(normal, nonPerturbedNormal), 0.0));`,
  );
}
