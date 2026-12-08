import {
  insertAfterChunk,
  replaceChunk,
  type ShaderSource,
} from "../shaderUtils";

/** Blend matching DIF paint charts. Only the Circle of Stones material set
 * supplies a parallax height in normal-map alpha and a rock-cover direction. */
export function injectRockTextureBlending(
  shader: ShaderSource,
  heightRelief: boolean,
) {
  const slots = [0, 1, 2];
  const varyings = [
    heightRelief ? "varying vec3 vRockCoverageNormal;" : "",
    ...slots.map((i) => `varying vec3 vRockChart${i};`),
  ].join("\n");
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "common",
    varyings +
      (heightRelief ? "\nattribute vec3 difRockCoverageNormal;\n" : "\n") +
      slots.map((i) => `attribute vec3 difRockChart${i};`).join("\n"),
  );
  if (heightRelief)
    shader.vertexShader = insertAfterChunk(
      shader.vertexShader,
      "beginnormal_vertex",
      "vRockCoverageNormal = transformNormalByInverseViewMatrix(normalMatrix * difRockCoverageNormal, viewMatrix);",
    );
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "begin_vertex",
    slots.map((i) => `vRockChart${i} = difRockChart${i};`).join("\n"),
  );
  let fragment = insertAfterChunk(
    shader.fragmentShader,
    "normalmap_pars_fragment",
    /* glsl */ `
  ${varyings}
#ifdef USE_MAP
#define DIF_ROCK_BLEND
#endif
${heightRelief ? "#define DIF_ROCK_HEIGHT" : ""}
#if defined(DIF_ROCK_BLEND) && defined(DIF_ROCK_HEIGHT) && defined(USE_NORMALMAP_TANGENTSPACE)
vec2 rockIntersection(vec2 uv, vec2 uvDx, vec2 uvDy, vec3 posDx, vec3 posDy, float nearWeight) {
  vec3 area = cross(posDx, posDy);
  float det = length(area);
  if (nearWeight <= 0.0 || det < 1.0e-12) return uv;
  vec3 n = area / det;
  vec3 eye = isOrthographic ? vec3(0., 0., 1.) : normalize(vViewPosition);
  float facing = dot(n, eye);
  if (facing <= 0.07) return uv;
  // Dual of the actual face basis. This also handles mirrored UVs and
  // nonuniformly scaled placements without inventing new paint coordinates.
  vec3 dualX = cross(posDy, n) / det, dualY = cross(n, posDx) / det;
  vec3 gradU = dualX * uvDx.x + dualY * uvDy.x;
  vec3 gradV = dualX * uvDx.y + dualY * uvDy.y;
  float uvPerMetre = max(length(gradU), length(gradV));
  float depth = min(0.095, (3.2 / 256.0) / max(uvPerMetre, 1.e-6));
  vec2 ray = -vec2(dot(eye, gradU), dot(eye, gradV)) * depth / facing;
  ray *= nearWeight * smoothstep(0.07, 0.25, facing);
  // Bound grazing travel and skip subpixel intersections.
  ray *= min(1., (4. / 256.) / max(length(ray), 1.e-8));
  if (length(ray) < 0.2 * max(length(uvDx), length(uvDy))) return uv;
  // Start on the upper envelope. The mid-height crossing has zero offset.
  vec2 top = uv - 0.5 * ray;
  float lastGap = 1.0 - textureGrad(normalMap, top, uvDx, uvDy).a;
  for (int i = 1; i <= 8; ++i) {
    float t = float(i) / 8.0;
    float gap = 1.0 - textureGrad(normalMap, top + t * ray, uvDx, uvDy).a - t;
    if (gap <= 0.0) {
      float f = lastGap / max(lastGap - gap, 1.e-6);
      return top + ray * (float(i - 1) + f) / 8.0;
    }
    lastGap = gap;
  }
  return top + ray;
}
#endif`,
  );
  // Declare after Three's roughness-map sampler. Use explicit gradients for
  // all lookups inside the strips, including during anisotropic filtering.
  fragment = insertAfterChunk(
    fragment,
    "roughnessmap_pars_fragment",
    /* glsl */ `
#ifdef DIF_ROCK_BLEND
void rockNeighbour(vec2 uv, float weight, vec2 dx, vec2 dy, vec3 dualX, vec3 dualY, vec3 base,
    inout vec3 colorSum, inout vec3 ormSum, inout vec3 normalSum) {
  if (weight <= 0.) return;
  colorSum += weight * textureGrad(map, uv, dx, dy).rgb;
  #ifdef USE_ROUGHNESSMAP
    ormSum += weight * textureGrad(roughnessMap, uv, dx, dy).rgb;
  #endif
  #ifdef USE_NORMALMAP_TANGENTSPACE
    vec3 n = textureGrad(normalMap, uv, dx, dy).xyz * 2. - 1.;
    vec3 t = dualX * dx.x + dualY * dy.x, b = dualX * dx.y + dualY * dy.y;
    float scale = inversesqrt(max(1.e-24, max(dot(t,t),dot(b,b))));
    normalSum += weight * normalize(base * n.z +
      scale * (t * n.x * normalScale.x + b * n.y * normalScale.y));
  #endif
}
#endif`,
  );
  fragment = replaceChunk(
    fragment,
    "map_fragment",
    /* glsl */ `
#ifdef DIF_ROCK_BLEND
  vec2 rockDx = dFdx(vMapUv), rockDy = dFdy(vMapUv);
  vec3 rockWeights = 1. - smoothstep(vec3(0.), vec3(1.), vec3(vRockChart0.z, vRockChart1.z, vRockChart2.z));
  float rockTotal = 1. + dot(rockWeights, vec3(1.));
  vec3 rockPosX = dFdx(-vViewPosition), rockPosY = dFdy(-vViewPosition);
  #if defined(DIF_ROCK_HEIGHT) && defined(USE_NORMALMAP_TANGENTSPACE)
    float rockFootprint = max(length(rockDx), length(rockDy));
    float rockNear = (1.0 - smoothstep(6., 16., length(vViewPosition))) *
      (1.0 - smoothstep(1., 4., 256. * rockFootprint));
    float rockInterior = 1. - max(rockWeights.x, max(rockWeights.y, rockWeights.z));
    vec2 rockUv = rockIntersection(vMapUv, rockDx, rockDy, rockPosX, rockPosY, rockNear * rockInterior);
  #else
    vec2 rockUv = vMapUv;
  #endif
  vec4 rockPaint = textureGrad(map, rockUv, rockDx, rockDy);
  vec3 rockORM = vec3(0.);
  #ifdef USE_ROUGHNESSMAP
    rockORM = textureGrad(roughnessMap, rockUv, rockDx, rockDy).rgb;
  #endif
  vec3 rockNeighbourNormal = vec3(0.);
  #ifdef FLAT_SHADED
    vec3 rockBase = normalize(cross(rockPosX, rockPosY));
  #else
    vec3 rockBase = normalize(vNormal);
  #endif
  vec3 rockDualX = cross(rockPosY, rockBase), rockDualY = cross(rockBase, rockPosX);
  ${slots
    .map(
      (
        i,
      ) => `rockNeighbour(vRockChart${i}.xy, rockWeights[${i}], dFdx(vRockChart${i}.xy), dFdy(vRockChart${i}.xy),
    rockDualX, rockDualY, rockBase, rockPaint.rgb, rockORM, rockNeighbourNormal);`,
    )
    .join("\n")}
  diffuseColor *= vec4(rockPaint.rgb / rockTotal, rockPaint.a);
#else
  #include <map_fragment>
#endif`,
  );
  fragment = replaceChunk(
    fragment,
    "normal_fragment_maps",
    /* glsl */ `
#if defined(DIF_ROCK_BLEND) && defined(USE_NORMALMAP_TANGENTSPACE)
  {
    vec3 rockN = textureGrad(normalMap, rockUv, rockDx, rockDy).xyz * 2.0 - 1.0;
    rockN.xy *= normalScale;
    normal = normalize(normalize(tbn * rockN) + rockNeighbourNormal);
  }
#else
  #include <normal_fragment_maps>
#endif`,
  );
  shader.fragmentShader = fragment;
}
