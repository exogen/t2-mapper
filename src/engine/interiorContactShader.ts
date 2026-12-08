import type { Texture, Vector2, Vector4 } from "three";
import {
  insertAfterChunk,
  insertBeforeChunk,
  type ShaderSource,
} from "../shaderUtils";

export interface InteriorContactUniforms {
  interiorContactMap: { value: Texture };
  /** World XZ minimum followed by the reciprocal world XZ size. */
  interiorContactBounds: { value: Vector4 };
  /** Origin used by the stored heights, then the highest possible contact. */
  interiorContactHeights: { value: Vector2 };
  /** One when the terrain atlas RGB already includes scene lighting. */
  interiorContactLit?: { value: number };
}

const unlit = { value: 0 };

/** Project the terrain's color and use its lighting when it has been captured. */
export function injectInteriorContact(
  shader: ShaderSource,
  uniforms: InteriorContactUniforms,
  surfaceUp = "transformNormalByInverseViewMatrix(transformedNormal, viewMatrix).y",
) {
  Object.assign(shader.uniforms, uniforms);
  shader.uniforms.interiorContactLit = uniforms.interiorContactLit ?? unlit;
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "common",
    "varying vec3 vInteriorContactWorld;\nvarying float vInteriorContactUp;",
  );
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "defaultnormal_vertex",
    `vInteriorContactUp = ${surfaceUp};`,
  );
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "worldpos_vertex",
    "vInteriorContactWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;",
  );
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    "common",
    /* glsl */ `
uniform sampler2D interiorContactMap;
uniform vec4 interiorContactBounds;
uniform vec2 interiorContactHeights;
uniform float interiorContactLit;
varying vec3 vInteriorContactWorld;
varying float vInteriorContactUp;

float contactHash(vec2 grid) {
  vec3 p = fract(vec3(grid.xyx) * 0.1031);
  p += dot(p, p.yzx + 33.33);
  return fract((p.x + p.y) * p.z);
}

float contactNoise(vec2 p) {
  vec2 cell = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(contactHash(cell), contactHash(cell + vec2(1., 0.)), f.x),
             mix(contactHash(cell + vec2(0., 1.)), contactHash(cell + 1.), f.x), f.y);
}`,
  );
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    "color_fragment",
    /* glsl */ `
float interiorContactCoverage = 0.0;
float unlitContactCoverage = 0.0;
vec3 interiorContactColor = vec3(0.0);
float groundFacing = smoothstep(0.12, 0.72, vInteriorContactUp);
// Skip both contact sampling and shaping above the widest possible fringe.
float maxContactClearance = mix(0.192, 1.075, groundFacing);
float embeddedLimit = mix(-0.12, -0.32, groundFacing);
if (vInteriorContactWorld.y < interiorContactHeights.y + maxContactClearance && vInteriorContactUp > -0.16) {
  vec2 contactUv = (vInteriorContactWorld.xz - interiorContactBounds.xy) * interiorContactBounds.zw;
  if (all(greaterThan(contactUv, vec2(0.0))) && all(lessThan(contactUv, vec2(1.0)))) {
    vec4 ground = textureLod(interiorContactMap, contactUv, 0.0);
    float clearance = vInteriorContactWorld.y - interiorContactHeights.x - ground.a;
    if (ground.a > -8192.0 && clearance > embeddedLimit && clearance < maxContactClearance) {
      vec2 land = vInteriorContactWorld.xz;
      float clump = contactNoise(land * 0.95);
      float islands = contactNoise(land * 2.6 + vec2(3.5, 17.1));
      float fringe = contactNoise(land * 5.1 + vec2(14.2, 7.3));
      float grit = contactNoise(land * 15.0 + vec2(10.1, 43.7));
      float wallReach = 0.09 + 0.075 * fringe;
      float floorReach = 0.30 + 0.49 * smoothstep(0.24, 0.77, clump) + 0.20 * fringe;
      float reach = mix(wallReach, floorReach, groundFacing);
      float feather = mix(0.027, 0.085, groundFacing);
      float outerEdge = 1.0 - smoothstep(reach - feather, reach + feather, clearance);
      float soilIslands = smoothstep(0.39, 0.60, islands * 0.57 + fringe * 0.31 + grit * 0.12);
      float crumbs = smoothstep(0.52, 0.72, fringe * 0.35 + grit * 0.65);
      float looseSoil = smoothstep(reach * 0.30, reach * 0.84, clearance);
      // Furthest from the terrain, separate clumps and crumbs leave the
      // masonry visible in the gaps.
      float contactPatch = outerEdge * mix(1.0, 0.76 * soilIslands + 0.20 * crumbs, looseSoil);
      float facingCoverage = mix(0.56, 0.99, groundFacing) * smoothstep(-0.16, 0.0, vInteriorContactUp);
      float embeddedFade = smoothstep(embeddedLimit, embeddedLimit * 0.24, clearance);
      interiorContactCoverage = contactPatch * facingCoverage * embeddedFade;
      // The embedded edge follows the renderer's exact ground color. Grain
      // and earth tint develop only toward the exposed end of each clump.
      float groundLuminance = dot(ground.rgb, vec3(0.2126, 0.7152, 0.0722));
      vec3 earth = groundLuminance * vec3(1.04, 0.84, 0.63);
      interiorContactColor = mix(ground.rgb, earth, 0.62 * looseSoil) *
        mix(1.0, mix(0.66, 0.94, grit), looseSoil);
      unlitContactCoverage = interiorContactCoverage * (1.0 - step(0.5, interiorContactLit));
      diffuseColor.rgb = mix(diffuseColor.rgb, interiorContactColor, unlitContactCoverage);
    }
  }
}`,
  );

  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    "roughnessmap_fragment",
    "roughnessFactor = mix(roughnessFactor, 0.94, unlitContactCoverage);",
  );
  shader.fragmentShader = insertAfterChunk(
    shader.fragmentShader,
    "metalnessmap_fragment",
    "metalnessFactor *= 1.0 - unlitContactCoverage;",
  );
  shader.fragmentShader = insertBeforeChunk(
    shader.fragmentShader,
    "opaque_fragment",
    "outgoingLight = mix(outgoingLight, interiorContactColor, interiorContactCoverage - unlitContactCoverage);",
  );
}
