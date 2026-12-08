import {
  Color,
  Float32BufferAttribute,
  Frustum,
  Quaternion,
  Sphere,
  InstancedMesh,
  MathUtils,
  Matrix4,
  Vector3,
  type BufferGeometry,
  type Material,
  type Object3D,
  type ShaderMaterial,
} from "three";
import {
  coversColumn,
  WATER_REPEAT,
  WATER_WAVE_SCALE,
  type WaterInfo,
} from "../collision/waterLevel";
import { insertAfterChunk, insertBeforeChunk } from "../shaderUtils";
import { bankWaveGlsl } from "./shoreWashShader";
import { timelineRandom } from "../stream/timelineRandom";
import {
  grassBands,
  grassBladeGeometry,
  grassMaterial,
} from "./terrainGrassBlades";
import { sedgeRootGeometry, type SedgeForm } from "./sedgeGeometry";
import { groundLitterGeometry } from "./terrainLitter";
import type { GameEngine } from "../engine/gameEngine";

type BankKind = SedgeForm | "roots" | "broadleaf" | "mud";
interface BankInstance {
  kind: BankKind;
  matrix: Matrix4;
  color: Color;
}
type BankFaces = Map<string, BankInstance[]>;

/** Seed each clipped terrain triangle separately. Neighboring camera sectors
 * can share only part of a shore and still generate identical plants there. */
export function swampBankInstances(
  bank: BufferGeometry,
  body: WaterInfo,
  cx: number,
  cz: number,
  faces?: BankFaces,
) {
  const patches: Record<BankKind, BankInstance[]> = {
    rushes: [],
    splaying: [],
    budding: [],
    roots: [],
    broadleaf: [],
    mud: [],
  };
  const pos = bank.getAttribute("position");
  const a = new Vector3(),
    ab = new Vector3(),
    ac = new Vector3(),
    n = new Vector3();
  const root = new Vector3(),
    along = new Vector3(),
    across = new Vector3(),
    up = new Vector3();
  const green = new Color(0x505d3c),
    straw = new Color(0x766d4c);
  const leafGreen = new Color(0x415e33),
    leafOlive = new Color(0x6a8145);
  const peat = new Color(0x705844),
    fiber = new Color(0xa3875d);
  const used = new Set<string>();
  function include(plant: BankInstance) {
    const m = plant.matrix.elements;
    if (Math.abs(m[12] - cx) <= 51 && Math.abs(m[14] - cz) <= 51)
      patches[plant.kind].push(plant);
  }
  for (let i = 0; i < pos.count; i += 3) {
    a.fromBufferAttribute(pos, i);
    ab.fromBufferAttribute(pos, i + 1);
    ac.fromBufferAttribute(pos, i + 2);
    // Peat extends 96 m from the sector centre; plants only use the inner
    // 51 m. Reject the whole face before walking its seeded candidates.
    if (
      Math.min(a.x, ab.x, ac.x) > cx + 51 ||
      Math.max(a.x, ab.x, ac.x) < cx - 51 ||
      Math.min(a.z, ab.z, ac.z) > cz + 51 ||
      Math.max(a.z, ab.z, ac.z) < cz - 51 ||
      Math.min(a.y, ab.y, ac.y) >= body.surfaceZ + 0.43 ||
      Math.max(a.y, ab.y, ac.y) <= body.surfaceZ - 1.05
    )
      continue;
    // Overlapping sectors contain the same clipped terrain faces. Reuse the
    // entire face's deterministic planting, including crowns outside the old
    // sector's cutoff. Only retain faces that can contribute in this sector.
    let plants: BankInstance[] | undefined;
    if (faces) {
      const key = `${a.x},${a.y},${a.z}:${ab.x},${ab.y},${ab.z}:${ac.x},${ac.y},${ac.z}`;
      used.add(key);
      const cached = faces.get(key);
      if (cached) {
        for (const plant of cached) include(plant);
        continue;
      }
      plants = [];
      faces.set(key, plants);
    }
    ab.sub(a);
    ac.sub(a);
    n.crossVectors(ab, ac);
    const area = Math.abs(n.y) * 0.5;
    n.normalize();
    if (n.y < 0.36) continue;
    const random = timelineRandom(a.x, a.z, ab.x, ab.z, ac.x, ac.z, 977);
    const attempts = Math.floor(8 * area + random());
    const grade = MathUtils.clamp(Math.hypot(n.x, n.z) / n.y, 0.12, 1.6);
    for (let j = 0; j < attempts; j++) {
      const radius = Math.sqrt(random()),
        v = radius * random();
      root
        .copy(a)
        .addScaledVector(ab, radius - v)
        .addScaledVector(ac, v);
      const { x, y, z } = root;
      const accept = random(),
        species = random(),
        size = random(),
        angle = 2 * Math.PI * random();
      const depth = body.surfaceZ - y;
      const distance = depth / grade;
      if (
        depth <= -0.43 ||
        depth >= 1.05 ||
        distance > 3.6 ||
        !coversColumn(body, z, x)
      )
        continue;
      const pocket =
        0.5 +
        0.26 * Math.sin(1.18 * x + 0.61 * z + 1.7 * Math.sin(z * 0.41)) +
        0.24 * Math.sin(0.79 * z - 0.5 * x);
      // Broad stretches of shelter leave breaks in the emergent shoots.
      // Floating crowns can pack together in the quieter water between them.
      const shelter =
        0.5 +
        0.28 * Math.sin(0.29 * x - 0.18 * z + 1.4 * Math.sin(0.13 * z)) +
        0.22 * Math.sin(0.34 * z + 0.16 * x);
      const scale = 0.64 + 0.54 * size;
      let kind: BankKind,
        spread = scale,
        height: number,
        color: Color;
      if (species < 0.19) {
        const shore =
          (1 - MathUtils.smoothstep(Math.abs(distance), 0.4, 1.45 + pocket)) *
          (1 - MathUtils.smoothstep(Math.abs(depth), 0.19, 0.43));
        if (
          accept >=
          shore * (0.12 + 0.88 * MathUtils.smoothstep(pocket, 0.16, 0.76))
        )
          continue;
        kind = "mud";
        up.copy(n);
        height = scale * 1.1;
        color = peat.clone();
      } else if (species < 0.58) {
        const edge =
          MathUtils.smoothstep(depth, 0.01, 0.11) *
          (1 - MathUtils.smoothstep(depth, 0.55, 1.05)) *
          (1 - MathUtils.smoothstep(distance, 0.35, 0.8 + 1.48 * pocket));
        if (
          accept >=
          edge *
            (0.18 +
              0.82 *
                MathUtils.smoothstep(
                  0.64 * pocket + 0.36 * shelter,
                  0.24,
                  0.66,
                ))
        )
          continue;
        kind = "broadleaf";
        up.set(0, 1, 0);
        root.y = body.surfaceZ - 0.012;
        spread = 0.98 + 0.86 * size;
        height = 0.51 + 0.18 * size;
        color = leafGreen.clone().lerp(leafOlive, 0.6 * pocket + 0.22 * size);
      } else {
        const shore =
          MathUtils.smoothstep(depth, -0.04, 0.12) *
          (1 - MathUtils.smoothstep(depth, 0.48, 0.85)) *
          (1 - MathUtils.smoothstep(distance, 1.1, 2.6 + pocket));
        const stand = MathUtils.smoothstep(
          0.53 * pocket + 0.47 * shelter,
          0.31,
          0.69,
        );
        if (accept >= shore * (0.055 + 0.85 * stand)) continue;
        kind =
          species < 0.78 ? "splaying" : species < 0.934 ? "rushes" : "budding";
        up.set(0, 1, 0);
        // Allow for the length below the surface. Only the tips of most
        // blades show at the mean level, with a few higher fruiting culms.
        height =
          Math.max(0, depth) +
          0.12 +
          0.33 * size * size +
          (kind === "budding" ? 0.095 : 0);
        color = green.clone().lerp(straw, 0.16 + 0.46 * (1 - pocket) * size);
      }
      along.set(Math.cos(angle), 0, Math.sin(angle));
      along.y = -(up.x * along.x + up.z * along.z) / up.y;
      along.normalize();
      across.crossVectors(along, up);
      const matrix = new Matrix4()
        .makeBasis(
          along.multiplyScalar(spread),
          up.multiplyScalar(height),
          across.multiplyScalar(spread),
        )
        .setPosition(root);
      const plant = {
        kind,
        matrix,
        color: color.multiplyScalar(0.75 + 0.43 * size),
      };
      plants?.push(plant);
      include(plant);
      if (
        kind !== "broadleaf" &&
        kind !== "mud" &&
        depth > 0.045 &&
        depth < 0.5 &&
        (size * 17.3 + species * 2.9 + accept * 9.1) % 1 < 0.13 + 0.19 * pocket
      ) {
        const snag = matrix.clone();
        // Seat each tangle in the very same crown. Scale its arch up from
        // the bed toward the still waterline while the loose ends hang down.
        snag.scale(new Vector3(0.52 + 0.66 * size, 1, 0.62 + 0.7 * pocket));
        snag.elements[5] = MathUtils.clamp(
          ((0.88 * depth + 0.018) * (0.78 + 0.34 * shelter)) / 0.18,
          0.46,
          2.3,
        );
        const tangle: BankInstance = {
          kind: "roots",
          matrix: snag,
          color: fiber.clone().multiplyScalar(0.76 + 0.32 * pocket),
        };
        plants?.push(tangle);
        include(tangle);
      }
    }
  }
  if (faces)
    for (const key of faces.keys()) if (!used.has(key)) faces.delete(key);
  return patches;
}

function floatBroadleaves(material: Material, bank: ShaderMaterial) {
  const build = material.onBeforeCompile;
  material.customProgramCacheKey = () => "swamp-floating-broadleaf";
  material.onBeforeCompile = function (shader, renderer) {
    build.call(this, shader, renderer);
    for (const key of ["uTime", "uWaterGrid", "uWaterBounds", "uWaveMagnitude"])
      shader.uniforms[key] = bank.uniforms[key];
    shader.vertexShader = insertAfterChunk(
      shader.vertexShader,
      "common",
      bankWaveGlsl,
    );
    // Apply after the native broadleaf crown rotation and distance fade,
    // before projection, fog, and shadow coordinates are computed.
    shader.vertexShader = insertBeforeChunk(
      shader.vertexShader,
      "project_vertex",
      `
      vec2 raftCenter = instanceMatrix[3].xz;
      vec2 drift = 0.015 * sin(vec2(0.17,0.12)*uTime + 0.93*raftCenter.yx);
      transformed.xz += vec2(dot(drift,instanceMatrix[0].xz)/dot(instanceMatrix[0].xz,instanceMatrix[0].xz),
                             dot(drift,instanceMatrix[2].xz)/dot(instanceMatrix[2].xz,instanceMatrix[2].xz));
      vec2 raftXZ = (modelMatrix * instanceMatrix * vec4(transformed,1.)).xz;
      vec2 local = mod(raftXZ-uWaterBounds.xy,${WATER_REPEAT}.0);
      transformed.y += bankWave(raftXZ,local).x / instanceMatrix[1].y;
    `,
    );
  };
}

// Both blade meshes use identical seven-vertex strips. Pad the shorter
// rush crown with collapsed strips, then instance both silhouettes together.
function addRushShape(
  ribbons: BufferGeometry,
  material: Material,
  firstRush: { value: number },
) {
  const rushes = grassBladeGeometry("rushes");
  ribbons.computeBoundingSphere();
  rushes.computeBoundingSphere();
  ribbons.boundingSphere!.union(rushes.boundingSphere!);
  for (const [source, name] of [
    ["position", "rushPosition"],
    ["normal", "rushNormal"],
    ["color", "rushColor"],
    ["bladeGrowth", "rushGrowth"],
  ]) {
    const data = rushes.getAttribute(source);
    const array = new Float32Array(
      ribbons.getAttribute(source).count * data.itemSize,
    );
    array.set(data.array);
    const last = array.slice(
      data.array.length - data.itemSize,
      data.array.length,
    );
    for (let i = data.array.length; i < array.length; i += data.itemSize)
      array.set(last, i);
    ribbons.setAttribute(
      name,
      new Float32BufferAttribute(array, data.itemSize),
    );
  }
  rushes.dispose();
  const build = material.onBeforeCompile;
  material.customProgramCacheKey = () => "mixed-marsh-sedges";
  material.onBeforeCompile = function (shader, renderer) {
    build.call(this, shader, renderer);
    shader.uniforms.firstRush = firstRush;
    shader.vertexShader = insertAfterChunk(
      shader.vertexShader,
      "common",
      `
      attribute vec3 rushPosition,rushNormal,rushColor;
      attribute vec4 rushGrowth;
      uniform int firstRush;
    `,
    );
    shader.vertexShader = insertBeforeChunk(
      shader.vertexShader,
      "uv_vertex",
      `
      bool rush = gl_InstanceID >= firstRush;
      vec3 tuftPosition = rush ? rushPosition : position;
      vec3 tuftNormal = rush ? rushNormal : normal;
      vec3 tuftColor = rush ? rushColor : color;
      vec4 tuftGrowth = rush ? rushGrowth : bladeGrowth;
      vec3 position = tuftPosition, normal = tuftNormal, color = tuftColor;
      vec4 bladeGrowth = tuftGrowth;
    `,
    );
  };
}

export function createSwampBankPlants(
  engine: GameEngine,
  parent: Object3D,
  modern: boolean,
  bankMaterial: ShaderMaterial,
) {
  let patches: ReturnType<typeof swampBankInstances> | null = null;
  const faces: BankFaces = new Map();
  let lastBank: BufferGeometry | null = null;
  const lastEye = new Vector3(Infinity, Infinity, Infinity);
  const facing = new Quaternion(),
    lastFacing = new Quaternion();
  const projection = new Matrix4(),
    viewProjection = new Matrix4();
  const frustum = new Frustum(),
    crown = new Sphere();
  const firstRush = { value: 0 };
  const visible: BankInstance[] = [];
  const layers = grassBands.flatMap((band) => {
    const parts: [BankKind, string, BufferGeometry][] = [];
    switch (band.kind) {
      case "blades":
        parts.push(
          ["splaying", "Marsh sedges", grassBladeGeometry("splaying")],
          ["budding", "Marsh bud tufts", grassBladeGeometry("budding")],
        );
        break;
      case "roots":
        parts.push(["roots", "Marsh root tangles", sedgeRootGeometry()]);
        break;
      case "broadleaf":
        parts.push([
          "broadleaf",
          "Floating bank broadleaves",
          groundLitterGeometry("broadleaf", true),
        ]);
        break;
      case "mud":
        parts.push([
          "mud",
          "Swamp mud clods",
          groundLitterGeometry("mud", true),
        ]);
        break;
      default:
        return [];
    }
    return parts.map(([kind, name, geometry]) => {
      const binding = grassMaterial(engine, band, modern);
      if (kind === "broadleaf")
        floatBroadleaves(binding.material, bankMaterial);
      if (kind === "splaying")
        addRushShape(geometry, binding.material, firstRush);
      let mesh: InstancedMesh | undefined;
      const installed: BankInstance[] = [];
      function clear() {
        mesh?.removeFromParent();
        mesh?.dispose();
        mesh = undefined;
        installed.length = 0;
      }
      return {
        update(waveReach: number) {
          visible.length = 0;
          // Reuse the list across two metres of travel and 0.10 radians of
          // camera rotation. Include plant height, wind and wave displacement.
          const reach = band.reach + 2;
          crown.radius = 3 + waveReach + 2 + 0.1 * (reach + 3 + waveReach);
          const collect = (form: BankKind) => {
            if (!patches) return;
            for (const plant of patches[form]) {
              crown.center.setFromMatrixPosition(plant.matrix);
              if (
                crown.center.distanceToSquared(lastEye) <= reach * reach &&
                frustum.intersectsSphere(crown)
              )
                visible.push(plant);
            }
          };
          collect(kind);
          if (kind === "splaying") {
            firstRush.value = visible.length;
            collect("rushes");
          }
          if (!visible.length) {
            if (mesh) mesh.visible = false;
            installed.length = 0;
            return;
          }
          if (!mesh || mesh.instanceMatrix.count < visible.length) {
            clear();
            mesh = new InstancedMesh(
              geometry,
              binding.material,
              Math.ceil(visible.length / 16) * 16,
            );
            mesh.name = name;
            mesh.receiveShadow = true;
            parent.add(mesh);
          }
          mesh.visible = true;
          mesh.count = visible.length;
          if (
            installed.length === visible.length &&
            visible.every((plant, i) => plant === installed[i])
          )
            return;
          installed.length = visible.length;
          for (let i = 0; i < visible.length; i++) {
            const { matrix, color } = visible[i];
            installed[i] = visible[i];
            mesh.setMatrixAt(i, matrix);
            mesh.setColorAt(i, color);
          }
          mesh.instanceMatrix.needsUpdate = true;
          mesh.instanceColor!.needsUpdate = true;
          mesh.computeBoundingSphere();
          if (kind === "broadleaf")
            mesh.boundingSphere!.radius += waveReach + 0.02;
        },
        dispose() {
          clear();
          geometry.dispose();
          binding.dispose();
        },
      };
    });
  });
  return {
    update(
      bank: BufferGeometry | null,
      body: WaterInfo,
      cx: number,
      cz: number,
      eye: Vector3,
    ) {
      const camera = engine.cameras.active;
      facing.setFromRotationMatrix(camera.matrixWorld);
      if (
        bank === lastBank &&
        lastEye.distanceToSquared(eye) <= 4 &&
        Math.abs(lastFacing.dot(facing)) >= Math.cos(0.05) &&
        projection.equals(camera.projectionMatrix)
      )
        return;
      if (bank !== lastBank)
        patches = bank && swampBankInstances(bank, body, cx, cz, faces);
      lastBank = bank;
      lastEye.copy(eye);
      lastFacing.copy(facing);
      projection.copy(camera.projectionMatrix);
      frustum.setFromProjectionMatrix(
        viewProjection.multiplyMatrices(projection, camera.matrixWorldInverse),
        camera.coordinateSystem,
        camera.reversedDepth,
      );
      const waveReach = 2 * WATER_WAVE_SCALE * Math.abs(body.waveMagnitude);
      for (const layer of layers) layer.update(waveReach);
      visible.length = 0;
    },
    dispose() {
      for (const layer of layers) layer.dispose();
    },
  };
}
