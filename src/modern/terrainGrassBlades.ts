import { injectFoliageRain } from "./rainSurfaceShader";
import {
  BufferGeometry,
  Color,
  DoubleSide,
  Float32BufferAttribute,
  MeshLambertMaterial,
  MeshStandardMaterial,
  Vector3,
} from "three";
import {
  effectLightUniforms,
  glslEffectLightUniforms,
  glslSurfaceEffectLights,
} from "../effectLightUniforms";
import { injectCustomFog } from "../fogShader";
import { globalFogUniforms } from "../globalFogUniforms";
import { lightsFragmentBeginByType } from "../lightsChunk";
import { glslColorSpace, insertAfterChunk, replaceChunk } from "../shaderUtils";
import { timelineRandom } from "../stream/timelineRandom";
import { acquireFoliageWind, glslFoliageWind } from "../engine/foliageWeather";
import { trackWeatherMaterial } from "../engine/weatherShaders";
import { appendFloweringCulm, type SedgeForm } from "./sedgeGeometry";
import { shadeGroundLitter } from "./terrainLitter";
import { bankDetailReach, shadeTerrainBank } from "./terrainBank";
import { bindOutdoorSky } from "./outdoorSky";
import type { GameEngine } from "../engine/gameEngine";

export const grassBands = [
  {
    kind: "blades",
    habitat: "grass",
    name: "Terrain grass blades",
    seed: 8,
    cellSize: 8,
    grid: 12,
    fadeStart: 19,
    reach: 34,
  },
  {
    kind: "cover",
    habitat: "grass",
    name: "Terrain grass cover",
    seed: 16,
    cellSize: 16,
    grid: 13,
    fadeStart: 55,
    reach: 88,
  },
  {
    kind: "stones",
    habitat: "stone",
    name: "Terrain stones",
    seed: 93,
    cellSize: 8,
    grid: 4,
    fadeStart: 23,
    reach: 39,
  },
  {
    kind: "broadleaf",
    habitat: "broadleaf",
    name: "Terrain broadleaf ground cover",
    seed: 101,
    cellSize: 8,
    grid: 11,
    fadeStart: 13,
    reach: 26,
  },
  {
    kind: "twigs",
    habitat: "twigs",
    name: "Terrain twigs",
    seed: 103,
    cellSize: 8,
    grid: 5,
    fadeStart: 16,
    reach: 30,
  },
  {
    kind: "roots",
    habitat: "roots",
    name: "Terrain exposed roots",
    seed: 107,
    cellSize: 8,
    grid: 3,
    fadeStart: 22,
    reach: 36,
  },
  {
    kind: "mud",
    habitat: "mud",
    name: "Terrain mud and gravel",
    seed: 113,
    cellSize: 8,
    grid: 11,
    fadeStart: 16,
    reach: 30,
  },
  {
    kind: "bank",
    habitat: "bank",
    name: "Terrain hillside sod and exposed earth",
    seed: 179,
    cellSize: 8,
    grid: 9,
    fadeStart: 19,
    reach: 36,
  },
] as const;

export type GrassBand = (typeof grassBands)[number];

/** Several crowns per instance. Leaves grow upright at the root and arch out
 * towards the tip. Longer leaves get an extra segment to round the silhouette. */
export function grassBladeGeometry(detail: boolean | SedgeForm) {
  const fine = detail !== false,
    sedge = typeof detail === "string";
  const seeds = { rushes: 937, splaying: 1859, budding: 1531 };
  const random = timelineRandom(sedge ? seeds[detail] : fine ? 631 : 859);
  const positions: number[] = [],
    normals: number[] = [],
    colors: number[] = [],
    growth: number[] = [],
    edges: number[] = [],
    indices: number[] = [];
  const root = new Color(0.74, 0.77, 0.63),
    fresh = sedge ? new Color(1.22, 1.29, 1.05) : new Color(1.78, 1.96, 1.37),
    dry = sedge ? new Color(1.45, 1.2, 0.82) : new Color(2.85, 2.17, 1.24);
  const pigment = new Color();
  const crowns = detail === "budding" ? 1 : sedge ? 2 : 4;
  for (let crown = 0; crown < crowns; crown++) {
    const azimuth = crown * 2.4 + random();
    const radius = Math.sqrt(random()) * (sedge ? 0.075 : fine ? 0.26 : 0.42);
    const cx = Math.cos(azimuth) * radius,
      cz = Math.sin(azimuth) * radius;
    const crownHeight = sedge ? 0.72 + random() * 0.26 : 0.23 + random() * 0.18;
    const bladeCount = detail === "rushes" ? 3 : fine ? 5 : 3;
    for (let blade = 0; blade < bladeCount; blade++) {
      const angle = azimuth + blade * 2.4 + random() * 0.65;
      const dx = Math.cos(angle),
        dz = Math.sin(angle);
      const x = cx + (random() - 0.5) * 0.09,
        z = cz + (random() - 0.5) * 0.09;
      const leading = sedge && crown === 0 && blade === 0;
      const arching = sedge && (detail === "splaying" || blade === 1);
      const height = leading
        ? 1
        : crownHeight * (0.65 + random() * (sedge ? 0.4 : 0.65));
      const lean =
        height *
        (arching
          ? 0.46 + 0.7 * random()
          : sedge
            ? 0.09 + 0.28 * random()
            : 0.22 + random() * 1.04);
      const width =
        (sedge ? (arching ? 0.015 : 0.009) : fine ? 0.008 : 0.014) *
        (0.65 + random() * 0.75);
      const droop = arching
        ? 0.18 + 0.28 * random()
        : sedge
          ? 0.045
          : 0.14 + 0.24 * (lean / height);
      const straw = random() ** 3 * 0.9;
      const tip = fresh.clone().lerp(dry, straw);
      if (detail === "budding" && leading) {
        appendFloweringCulm(
          { positions, normals, colors, indices, growth },
          new Vector3(x, -0.025, z),
          angle,
          height,
          lean,
          droop,
        );
        continue;
      }
      const first = positions.length / 3;
      const section = (t: number, side: number) => {
        growth.push(t, height, dx, dz);
        const w = side * width * (1 - t * t);
        const bend = t * t * lean;
        positions.push(
          x + bend * dx - w * dz,
          -0.025 + height * (t - droop * t * t * t),
          z + bend * dz + w * dx,
        );
        if (!fine) edges.push(-w * dz, w * dx);
        // A tuft has an upward sky-facing canopy. The two edges roll away
        // from the blade's centerline so its lighting has a soft cross-section.
        normals.push(
          dx * (0.28 + 0.56 * t) - dz * side * 0.36,
          0.88,
          dz * (0.28 + 0.56 * t) + dx * side * 0.36,
        );
        pigment
          .copy(root)
          .lerp(tip, Math.min(1, t * 1.24))
          .multiplyScalar(0.87 + 0.13 * t);
        colors.push(pigment.r, pigment.g, pigment.b);
      };
      section(0, -1);
      section(0, 1);
      const sections = fine
        ? height > 0.32
          ? [0.42, 0.77]
          : [0.6]
        : blade === 0
          ? [0.6]
          : [];
      let edge = first;
      for (const t of sections) {
        section(t, -1);
        section(t, 1);
        indices.push(edge, edge + 1, edge + 2, edge + 2, edge + 1, edge + 3);
        edge += 2;
      }
      section(1, 0);
      indices.push(edge, edge + 1, edge + 2);
    }
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(positions, 3));
  geometry.setAttribute("normal", new Float32BufferAttribute(normals, 3));
  geometry.normalizeNormals();
  geometry.setAttribute("color", new Float32BufferAttribute(colors, 3));
  geometry.setAttribute("bladeGrowth", new Float32BufferAttribute(growth, 4));
  if (!fine)
    geometry.setAttribute("bladeEdge", new Float32BufferAttribute(edges, 2));
  geometry.setIndex(indices);
  return geometry;
}

export function grassMaterial(
  engine: Pick<GameEngine, "invalidate" | "scheduler">,
  band: GrassBand,
  modern: boolean,
) {
  const grass = band.habitat === "grass";
  const thin = grass || band.kind === "broadleaf";
  const bank = band.kind === "bank";
  const breeze = thin || bank ? acquireFoliageWind(engine) : undefined;
  const options = {
    vertexColors: true,
    ...(thin || bank ? { side: DoubleSide } : {}),
  };
  const material = modern
    ? new MeshStandardMaterial({
        ...options,
        roughness: band.kind === "broadleaf" ? 0.69 : 0.94,
        metalness: 0,
      })
    : new MeshLambertMaterial(options);
  trackWeatherMaterial(material);
  material.customProgramCacheKey = () => "terrain-cover-" + band.kind;
  material.onBeforeCompile = (shader) => {
    injectCustomFog(shader, globalFogUniforms);
    if (breeze) {
      shader.uniforms.foliageWind = breeze.wind;
      injectFoliageRain(shader);
    }
    shader.vertexShader = insertAfterChunk(
      shader.vertexShader,
      "common",
      (band.kind === "cover" ? "attribute vec2 bladeEdge; " : "") +
        (grass ? "attribute vec4 bladeGrowth; " : "") +
        (thin || bank
          ? `${glslFoliageWind}
        vec2 localGrassWind() {
          // Convert a fraction of shoot height into the two support tangents.
          // Tall weeds can have several times the vertical scale of a short tuft.
          vec3 x = instanceMatrix[0].xyz, z = instanceMatrix[2].xyz;
          return foliageWind.z * length(instanceMatrix[1].xyz) *
            vec2(dot(foliageWind.xy, x.xz) / dot(x,x), dot(foliageWind.xy, z.xz) / dot(z,z));
        }`
          : ""),
    );
    shader.vertexShader = insertAfterChunk(
      shader.vertexShader,
      "uv_vertex",
      `float range = distance(cameraPosition, (modelMatrix * instanceMatrix[3]).xyz);
      float reach = ${band.reach.toFixed(1)}, fadeStart = ${band.fadeStart.toFixed(1)};
      ${bank ? `if (bankPart.z > 0.5) { fadeStart = 10.0; reach = ${bankDetailReach.toFixed(1)}; }` : ""}
      if (range >= reach) { gl_Position = vec4(2.,2.,2.,1.); return; }
      float fade = 1.0 - smoothstep(fadeStart, reach, range);`,
    );
    if (grass) {
      shader.vertexShader = insertAfterChunk(
        shader.vertexShader,
        "beginnormal_vertex",
        `
        // Both lateral axes lie in the support triangle. Project gravity into
        // that frame so every tuft trails downhill regardless of its rotation.
        vec2 fallLine = -vec2(normalize(instanceMatrix[0].xyz).y, normalize(instanceMatrix[2].xyz).y);
        float incline = length(fallLine);
        float drape = smoothstep(0.50, 0.80, incline);
        fallLine /= max(incline, 0.0001);
        objectNormal = mix(objectNormal, vec3(0.24*fallLine.x, 1., 0.24*fallLine.y),
          0.55 * drape * bladeGrowth.x);`,
      );
      shader.vertexShader = insertAfterChunk(
        shader.vertexShader,
        "color_vertex",
        `
        // Vary the upper blades from cool green to pale straw. Two crossing
        // waves group similar tufts, with a little variation at each root.
        vec2 tuft = instanceMatrix[3].xz;
        vec2 waves = abs(2.0 * fract(vec2(dot(tuft, vec2(0.039, 0.053)),
                                          dot(tuft, vec2(-0.061, 0.028)))) - 1.0);
        float fleck = fract(dot(fract(tuft * vec2(0.127, 0.351)), vec2(17.7, 13.1)));
        float dry = smoothstep(0.24, 0.79, dot(waves, vec2(0.39, 0.33)) + 0.28 * fleck);
        float value = dot(instanceColor, vec3(0.2126, 0.7152, 0.0722));
        vec3 leaf = mix(instanceColor, vec3(value), 0.32) *
          mix(vec3(0.78, 1.27, 1.14), vec3(1.82, 1.43, 0.97), dry);
        leaf += vec3(0.004, 0.006, 0.004) * (0.5 + dry);
        vColor.rgb = color.rgb * mix(instanceColor, leaf, smoothstep(0.0, 0.18, position.y));`,
      );
    }
    // Roots follow the triangle while shoots lean toward the sampled normal.
    // This makes the instance basis slightly sheared. Its cofactor matrix
    // transforms normals correctly up to a positive scale, removed by Three.
    shader.vertexShader = replaceChunk(
      shader.vertexShader,
      "defaultnormal_vertex",
      `
      vec3 basisX = instanceMatrix[0].xyz, basisY = instanceMatrix[1].xyz, basisZ = instanceMatrix[2].xyz;
      mat3 leafNormals = mat3(cross(basisY,basisZ), cross(basisZ,basisX), cross(basisX,basisY));
      vec3 transformedNormal = normalMatrix * (leafNormals * objectNormal);
    `,
    );
    shader.vertexShader = insertAfterChunk(
      shader.vertexShader,
      "begin_vertex",
      `
      ${thin ? "vec3 root = (modelMatrix * instanceMatrix[3]).xyz;" : ""}
      ${band.kind === "cover" ? "transformed.xz += bladeEdge * 1.15 * smoothstep(12.0, 55.0, range);" : ""}
      ${
        grass
          ? `
      float t = bladeGrowth.x, bladeHeight = bladeGrowth.y;
      transformed.xz += fallLine * (drape * bladeHeight * t * t * 1.22);
      float shoulder = t * pow2(1.0-t) * (1.0-t);
      transformed.y = mix(transformed.y, -0.025 + bladeHeight * (2.25 * shoulder + 0.13*t), drape);`
          : ""
      }
      ${
        !thin
          ? ""
          : `
        float lever = ${grass ? "bladeHeight * t*t" : "max(0.0, transformed.y)"};
        if (foliageWind.z > 0.0 && lever > 0.0) {
          float gust = foliageGust(root.xz);
          transformed.xz += localGrassWind() * lever * (0.67 * gust);
        }
        if (foliageRainIntensity > 0.0 && range < 32.0 && ${grass ? "lever" : "litterCoord.x"} > 0.0) {
          ${
            grass
              ? `vec2 key = root.xz + bladeGrowth.zw * 11.3;
               float hit = foliageImpact(key, 0.25, root) * lever * (1.0-smoothstep(18.0,32.0,range));
               transformed.y -= 0.22 * hit * (1.0 - 0.65*drape);
               transformed.xz += 0.15 * hit * bladeGrowth.zw;`
              : `float hit = foliageImpact(root.xz + 29.1 * pieceCenter, 0.37, root);
               transformed.y -= 0.014 * hit * pow2(max(litterCoord.x, 0.0));`
          }
        }`
      }
      ${bank ? "" : "transformed.y = mix(-0.07, transformed.y, fade);"}`,
    );
    if (bank) shadeTerrainBank(shader, modern);
    else if (band.habitat !== "grass")
      shadeGroundLitter(shader, band.kind, modern);
    // The authored normals describe the whole canopy and stay upright on
    // both sides. Three already flips a double-sided back face in this chunk.
    if (grass)
      shader.fragmentShader = insertAfterChunk(
        shader.fragmentShader,
        "normal_fragment_begin",
        "normal *= faceDirection;",
      );
    const pars = modern
      ? "lights_physical_pars_fragment"
      : "lights_lambert_pars_fragment";
    if (thin || bank)
      shader.fragmentShader = insertAfterChunk(
        shader.fragmentShader,
        pars,
        `
      void grassSun(const in IncidentLight light, const in vec3 p, const in vec3 n,
        const in vec3 eye, const in vec3 coat, const in ${modern ? "PhysicalMaterial" : "LambertMaterial"} leaf,
        inout ReflectedLight result) {
        RE_Direct(light, p, n, eye, coat, leaf, result);
        // Forward transmission through thin leaves, using the already
        // shadowed incident light so tips cannot glow inside a cast shadow.
        float through = pow2(saturate(-dot(light.direction, eye))) * (1.0 - saturate(dot(n, light.direction)));
        result.directDiffuse += ${bank ? "step(2.5,vBankPart) * " : ""}0.42 * through * light.color * BRDF_Lambert(leaf.diffuseColor) * vec3(0.9, 1.0, 0.65);
      }`,
      );
    let lights = lightsFragmentBeginByType({
      directional: thin || bank ? "grassSun" : "RE_Direct",
      groundReceiver: modern,
    });
    if (modern) {
      Object.assign(shader.uniforms, effectLightUniforms);
      shader.fragmentShader = insertAfterChunk(
        shader.fragmentShader,
        "common",
        glslColorSpace + glslEffectLightUniforms,
      );
      lights += glslSurfaceEffectLights;
    }
    shader.fragmentShader = replaceChunk(
      shader.fragmentShader,
      "lights_fragment_begin",
      lights,
    );
  };
  const releaseSky =
    material instanceof MeshStandardMaterial
      ? bindOutdoorSky(engine, material)
      : undefined;
  return {
    material,
    dispose() {
      breeze?.release();
      releaseSky?.();
      material.dispose();
    },
  };
}
