import { injectFoliageRain } from "./rainSurfaceShader";
import { Matrix4, MeshDepthMaterial, Vector4 } from "three";
import type { DTSShapeData } from "../dts/dtsTypes";
import { treeNodeTransform } from "./treeGeometry";
import {
  insertAfterChunk,
  replaceChunk,
  type ShaderSource,
} from "../shaderUtils";
import { glslFoliageWind } from "../engine/foliageWeather";
import { injectVineFiberVertices } from "./treeVineFibers";

// The row maps a mesh-local position to normalized trunk height. DTS crown
// objects and rigid trunk batches each have a different local origin.
export function treeHeightRow(data: DTSShapeData, nodeIndex?: number) {
  const e = (
    nodeIndex === undefined ? new Matrix4() : treeNodeTransform(data, nodeIndex)
  ).elements;
  const { min, max } = data.bounds;
  return new Vector4(e[1], e[5], e[9], e[13] - min[2]).divideScalar(
    Math.max(1, max[2] - min[2]),
  );
}

export interface TreeMotion {
  wind: { value: Vector4 };
  height: Vector4;
  vineFibers?: true;
  /** Relative wind roll of a dense crown at this LOD. */
  bend: number;
  kind:
    | "wood"
    | "twigs"
    | "twigCard"
    | "spray"
    | "plant"
    | "crown"
    | "branch"
    | "rosette";
}

export function applyTreeMotion(
  shader: ShaderSource,
  motion: TreeMotion,
  shadowPass = false,
) {
  const detailed = motion.kind === "crown";
  const folded = detailed || motion.kind === "twigCard";
  const plant = motion.kind === "plant";
  const spray = motion.kind === "spray" || plant || detailed;
  const rigid = motion.kind === "wood" || motion.kind === "branch";
  const rosette = motion.kind === "rosette";
  const localPosition = motion.vineFibers ? "transformed" : "position";
  Object.assign(shader.uniforms, {
    foliageWind: motion.wind,
    treeHeight: { value: motion.height },
    ...(spray && { sprayBend: { value: motion.bend } }),
  });
  if (!rigid) injectFoliageRain(shader);
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "common",
    `
    ${folded ? "attribute vec4 leafDetail;" : ""}
    ${detailed ? "varying float vOpenStem;" : ""}
    ${glslFoliageWind}
    uniform vec4 treeHeight;
    ${rosette ? "attribute vec2 bladeWind;" : ""}
    ${spray ? "uniform float sprayBend;" : ""}
`,
  );
  shader.vertexShader = insertAfterChunk(
    shader.vertexShader,
    "begin_vertex",
    `
    ${detailed ? "vOpenStem = max(0.0,1.0-leafDetail.w);" : ""}
    ${folded ? "vec2 windUv = uv+leafDetail.xy;" : !rigid && !rosette ? "vec2 windUv = uv;" : ""}
    float tip = ${rigid || rosette ? "0.0" : "clamp(1.0-windUv.y,0.0,1.0)"};
    float treeLevel = dot(treeHeight, vec4(${localPosition},1.0));
    if (${rigid ? "foliageWind.z > 0.0 && treeLevel > 0.32" : "foliageWind.z > 0.0 || foliageRainIntensity > 0.0"}) {
      vec3 world = (modelMatrix * vec4(${localPosition},1.0)).xyz;
      // A graft and its parent can live under differently rotated DTS nodes.
      // Apply one world displacement, even on nonuniformly scaled instances.
      ${
        shadowPass
          ? `mat3 toLocal = inverse(mat3(modelMatrix));
           float worldHeight = 1.0 / max(length(treeHeight.xyz * toLocal), 0.001);`
          : `// The lit pass already has the inverse-transpose model-view matrix.
           float worldHeight = 1.0 / max(length(normalMatrix * treeHeight.xyz), 0.001);`
      }
      vec3 displacement = vec3(0.0);
      ${folded || rosette ? `vec2 blade = ${rosette ? "bladeWind" : "vec2(leafDetail.w-2.,leafDetail.z)"};` : ""}
      if (foliageWind.z > 0.0) {
        float crown = smoothstep(0.32, 1.0, treeLevel);
        float gust = foliageGust(world.xz);
        // Bound structural travel in metres even on oversized mission trees.
        float sway = min(0.012 * worldHeight, 0.20) * crown*crown * gust;
        float phase = dot(world.xz, foliageWind.xy) * 0.16 - foliageWind.w * 1.37;
        float roll = sin(phase + world.y*0.21);
        sway += min(0.003 * worldHeight, 0.05) * tip * roll;
        displacement.xz = foliageWind.xy * foliageWind.z * sway;
        ${
          !rigid && !rosette
            ? `float margin = clamp(2.0*windUv.x-1.0, -1.0, 1.0);
               displacement.y += min(0.004 * worldHeight, 0.07) * margin * tip * roll
                 * foliageWind.z ${spray ? "* sprayBend" : ""};`
            : ""
        }
        ${
          folded || rosette
            ? `float flutter = sin(2.13*foliageWind.w + phase*0.32 + blade.x);
               transformed += normal * (blade.y * foliageWind.z * (0.15 + 0.11*gust) * flutter);`
            : ""
        }
      }
      ${
        !rigid
          ? `if (foliageRainIntensity > 0.0) {
            float dip = 0.0;
            ${
              !rosette
                ? `// A painting represents many leaves. Give its free edge a small
                   // local response, also inherited by the blades attached to it.
                   vec2 patchKey = floor(world.xz * 0.7) + floor(world.y * 0.6) * vec2(7.1, -2.3);
                   if (tip > 0.0) dip = 0.033 * tip*tip * foliageImpulse(patchKey, 0.22);`
                : ""
            }
            ${
              folded || rosette
                ? `if (blade.y > 0.0) {
                     // All vertices of one leaf share its phase. Bend distance is
                     // authored along the leaf and goes to zero at the petiole.
                     vec2 key = modelMatrix[3].xz + blade.x * vec2(31.7, -12.9);
                     float hit = foliageImpulse(key, 0.47);
                     if (hit != 0.0) {
                       vec3 localUp = ${shadowPass ? "toLocal[1]" : "viewMatrix[1].xyz * normalMatrix"};
                       dip += 0.24 * blade.y * hit / length(localUp);
                     }
                   }`
                : ""
            }
            // The painted spray and its attached blade bend down at the same
            // world point. One shelter sample masks their combined displacement.
            if (dip != 0.0) displacement.y -= dip * rainExposureMask(world);
          }`
          : ""
      }
      transformed += ${shadowPass ? "toLocal * displacement" : "(mat3(viewMatrix) * displacement) * normalMatrix"};
    }`,
  );
  if (motion.vineFibers) injectVineFiberVertices(shader);
  if (plant) {
    shader.fragmentShader = replaceChunk(
      shader.fragmentShader,
      "map_fragment",
      `
      #ifdef USE_MAP
      if (vMapUv.y > 1.5) {
        ${
          shadowPass
            ? "// Solid sheaths and petioles write their own silhouette."
            : `
        // Fine axial fibres follow the shoot. Reduce their contrast when the
        // camera footprint can no longer resolve an individual rib.
        float len = vMapUv.y-2.0;
        vec2 tissueUv = vec2(0.40+0.18*vMapUv.x, 0.78-0.46*len);
        vec3 tissuePaint = texture2D(map,tissueUv).rgb;
        float mottling = dot(tissuePaint, vec3(0.22,0.66,0.12));
        float cord = 16.0*vMapUv.x + 0.21*sin(8.0*len + 5.0*vMapUv.x);
        float visible = 1.0-smoothstep(0.18,0.50,fwidth(cord));
        diffuseColor.rgb *= 0.76 + 0.67*smoothstep(0.02,0.24,mottling)
          + visible*(0.062*cos(6.283*cord)+0.024*cos(13.71*cord));`
        }
      } else {
        #include <map_fragment>
      }
      #endif`,
    );
  }
  if (detailed) {
    shader.fragmentShader = insertAfterChunk(
      shader.fragmentShader,
      "common",
      "varying float vOpenStem;",
    );
    shader.fragmentShader = insertAfterChunk(
      shader.fragmentShader,
      "map_fragment",
      `
      #ifdef USE_MAP
        // The two stock dense paintings differ at the cut-off stem under the
        // lowest leaves. Hide that exposed wood where the lobe has no support.
        float stub = vOpenStem * smoothstep(0.913,0.956,vMapUv.y)
          * (1.0-smoothstep(0.91,1.20,diffuseColor.g/max(diffuseColor.r,0.0001)));
        diffuseColor.a *= 1.0-stub;
      #endif`,
    );
  }
}

export function treeDepthMaterial(motion: TreeMotion) {
  const depth = new MeshDepthMaterial();
  depth.customProgramCacheKey = () => `tree-depth-${motion.kind}`;
  depth.onBeforeCompile = (shader) => {
    // Three updates the inverse-transpose for lit draws only.
    applyTreeMotion(shader, motion, true);
    if (motion.kind !== "wood" && motion.kind !== "branch") {
      // Three supplies the cutout threshold (including an MSAA contour).
      // Blended paintings with no alpha test still need a binary silhouette.
      shader.fragmentShader = insertAfterChunk(
        shader.fragmentShader,
        "alphatest_fragment",
        "#ifndef USE_ALPHATEST\nif (diffuseColor.a < 0.5) discard;\n#endif",
      );
    }
  };
  return depth;
}
