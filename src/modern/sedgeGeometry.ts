import { Vector3 } from "three";
import { timelineRandom } from "../stream/timelineRandom";
import {
  appendBranch,
  createLitterMesh,
  finishLitterGeometry,
} from "./terrainLitter";

export type SedgeForm = "rushes" | "splaying" | "budding";

interface BladeMesh {
  positions: number[];
  normals: number[];
  colors: number[];
  indices: number[];
  growth: number[];
}

/** A three-sided sedge culm carries a few spikes at the same joint. Each
 * folded husk hugs its spike at the base and ends in a fine point. */
export function appendFloweringCulm(
  blade: BladeMesh,
  base: Vector3,
  heading: number,
  height: number,
  lean: number,
  droop: number,
) {
  const mesh = createLitterMesh();
  const random = timelineRandom(737);
  const dx = Math.cos(heading),
    dz = Math.sin(heading);
  const pointAt = (t: number) =>
    new Vector3(
      base.x + dx * lean * t * t,
      base.y + height * (t - droop * t * t * t),
      base.z + dz * lean * t * t,
    );
  const sections = [0, 0.42, 0.77, 1];
  appendBranch(
    mesh,
    sections.map((t) => {
      const p = pointAt(t);
      return [p.x, p.y, p.z, 0.0085 - 0.004 * t];
    }),
    5,
    false,
  );
  const stemVertices = mesh.positions.length / 3;
  const tip = pointAt(1);
  // The whole head follows its culm's tip in both wind and rain.
  for (let spike = 0; spike < 4; spike++) {
    const angle = heading + spike * 2.4;
    const reach = spike === 0 ? 0.022 : 0.044 + 0.026 * random();
    const axis = new Vector3(
      Math.cos(angle) * reach,
      0.049 + random() * 0.034,
      Math.sin(angle) * reach,
    );
    const side = new Vector3(-Math.sin(angle), 0, Math.cos(angle));
    const across = new Vector3().crossVectors(axis, side).normalize();
    const base = tip.clone().addScaledVector(axis, 0.2);
    const shoulder = tip.clone().addScaledVector(axis, 0.53);
    const end = tip.clone().add(axis);
    appendBranch(
      mesh,
      [
        [tip.x, tip.y, tip.z, 0.0038],
        [base.x, base.y, base.z, 0.007],
        [shoulder.x, shoulder.y, shoulder.z, 0.011],
        [end.x, end.y, end.z, 0.0014],
      ],
      4,
      false,
    );
    for (let husk = 0; husk < 22; husk++) {
      const t = husk / 22;
      const turn = 2.4 * husk + angle;
      const radial = side
        .clone()
        .multiplyScalar(Math.cos(turn))
        .addScaledVector(across, Math.sin(turn));
      const rim = new Vector3().crossVectors(axis, radial).normalize();
      const foot = base
        .clone()
        .lerp(end, t)
        .addScaledVector(radial, 0.006 * Math.sin(Math.PI * (0.12 + 0.88 * t)));
      const fold = foot
        .clone()
        .addScaledVector(axis, 0.08)
        .addScaledVector(radial, 0.009 * (1 - 0.55 * t));
      const point = fold
        .clone()
        .addScaledVector(axis, 0.14)
        .addScaledVector(radial, 0.005);
      const width = 0.0062 * (1 - 0.48 * t);
      const i = mesh.positions.length / 3;
      const value = 0.88 + random() * 0.36;
      for (const [v, shade] of [
        [foot, 0.7],
        [fold.clone().addScaledVector(rim, -width), 1.03],
        [fold.clone().addScaledVector(rim, width), 0.89],
        [point, 1.3],
      ] as const) {
        mesh.positions.push(v.x, v.y, v.z);
        mesh.colors.push(
          1.53 * value * shade,
          1.62 * value * shade,
          0.57 * value * shade,
        );
      }
      mesh.indices.push(i, i + 1, i + 3, i, i + 3, i + 2);
    }
  }
  const start = blade.positions.length / 3;
  blade.positions.push(...mesh.positions);
  blade.colors.push(...mesh.colors);
  for (const i of mesh.indices) blade.indices.push(start + i);
  const facing = new Vector3();
  for (let i = 0; i < mesh.positions.length / 3; i++) {
    const onStem = i < stemVertices;
    const t = onStem ? sections[Math.floor(i / 5)] : 1;
    const center = onStem ? pointAt(t) : tip;
    facing.fromArray(mesh.positions, 3 * i).sub(center);
    facing.y += onStem ? 0.009 : 0.045;
    facing.normalize();
    blade.normals.push(facing.x, facing.y, facing.z);
    blade.growth.push(t, height, dx, dz);
  }
}

/** Fibrous wrack snags on the lower stems. Interlacing strands gather to
 * one side of the crown, then finer rootlets trail back into the pool. */
export function sedgeRootGeometry() {
  const mesh = createLitterMesh();
  const random = timelineRandom(845);
  type Section = Parameters<typeof appendBranch>[1][number];
  for (let strand = 0; strand < 18; strand++) {
    const angle = 2 * Math.PI * random();
    const turns = (strand % 2 ? -1 : 1) * (5.3 + 6.7 * random());
    const reach = 0.18 + 0.18 * random(),
      radius = 0.022 + 0.032 * random();
    const strandBase = 0.043 * Math.sin(angle),
      arch = 0.15 + 0.045 * random();
    const trail = 0.09 + 0.07 * random(),
      r = 0.0028 + 0.0028 * random();
    const path: Section[] = [];
    for (let j = 0; j <= 17; j++) {
      const t = j / 17,
        curl = angle + turns * t + 0.3 * Math.sin(9 * t + angle);
      const bow = Math.sin(Math.PI * t),
        reachKnot = Math.min(1, t * 4);
      // Some fibers come up from the bed; others thread the same bundle
      // just under the surface. A shared bend winds them around each other.
      const rise =
        strand % 4 ? 0.72 + 0.28 * reachKnot : 1 - (1 - reachKnot) ** 2;
      path.push([
        reach * t + radius * bow * Math.sin(curl * 0.84),
        arch * rise + 0.55 * radius * bow * Math.cos(curl) - trail * t ** 4,
        strandBase + 0.06 * Math.sin(4 * t) + radius * Math.sin(curl) * bow,
        r * (1 - 0.8 * t),
      ]);
    }
    // These 3–6 mm fibers keep their bends and fork joints with a triangular
    // section. The intervening rings were below a pixel from the bank.
    appendBranch(
      mesh,
      path.filter((_, j) => j % 2 === 0 || j === 17),
      3,
      false,
    );
    for (const j of [6, 10, 14]) {
      const [x, y, z, radiusAtFork] = path[j];
      const twig: Section[] = [];
      const yaw = angle + j * 0.72,
        length = 0.06 + 0.067 * random();
      for (let k = 0; k <= 3; k++) {
        const t = k / 3,
          curl = yaw + 1.9 * t;
        twig.push([
          x + t * length * Math.cos(curl),
          y - 0.06 * t * t + 0.016 * Math.sin(3.7 * t),
          z + t * length * Math.sin(curl),
          radiusAtFork * (0.6 - 0.48 * t),
        ]);
      }
      appendBranch(mesh, twig, 3, false);
    }
  }
  return finishLitterGeometry(mesh);
}
