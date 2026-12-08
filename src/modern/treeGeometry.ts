import {
  BufferGeometry,
  DataUtils,
  Float16BufferAttribute,
  Float32BufferAttribute,
  Matrix4,
  Quaternion,
  Vector3,
} from "three";
import { dtsQuaternion, dtsVector } from "../dts/dtsGeometry";
import type { DTSShapeData } from "../dts/dtsTypes";

// Compute in asset space. An instance can realize a lower LOD while its frozen
// world matrices still describe its previous parent or frame.
export function treeNodeTransform(data: DTSShapeData, index: number) {
  const rest = new Matrix4(),
    local = new Matrix4(),
    unit = new Vector3(1, 1, 1);
  for (let i = index; i >= 0; i = data.nodes[i].parentIndex)
    rest.premultiply(
      local.compose(
        dtsVector(data.defaultTranslations, i * 3),
        dtsQuaternion(data.defaultRotations, i * 4),
        unit,
      ),
    );
  return rest;
}

export function buffers() {
  return {
    position: [] as number[],
    normal: [] as number[],
    uv: [] as number[],
    color: [] as number[],
    indices: [] as number[],
  };
}

// Colors may exceed one and wind phases and offsets may be signed. Half
// floats preserve those ranges while positions and painted UVs stay exact.
export function treeHalfAttribute(values: number[], size: number) {
  const attr = new Float16BufferAttribute(values.length, size);
  for (let i = 0; i < values.length; i++)
    attr.array[i] = DataUtils.toHalfFloat(values[i]);
  return attr;
}

export function geometry(b: ReturnType<typeof buffers>) {
  const g = new BufferGeometry();
  g.setAttribute("position", new Float32BufferAttribute(b.position, 3));
  if (b.normal.length) g.setAttribute("normal", treeHalfAttribute(b.normal, 3));
  g.setAttribute("uv", new Float32BufferAttribute(b.uv, 2));
  if (b.color.length) g.setAttribute("color", treeHalfAttribute(b.color, 3));
  g.setIndex(b.indices);
  g.computeBoundingSphere();
  return g;
}

export interface WoodPoint {
  p: Vector3;
  radius: number;
  u?: number;
  v?: number;
  color?: [number, number, number];
}
/** Physical size of an Oldwood tile. Broad feet keep their original plates.
 * Below that scale the grain shrinks more slowly than the wood carrying it. */
export function oldwoodTileSize(girthPerTile: number) {
  const fullSize = 3.6;
  return Math.max(
    girthPerTile,
    fullSize * (Math.max(0.001, girthPerTile) / fullSize) ** 0.32,
  );
}

export function addWoodTube(
  wood: ReturnType<typeof buffers>,
  path: WoodPoint[],
  sides: number,
  reference: Vector3,
  repeat: number | "girth" | "oldwood",
) {
  const first = wood.position.length / 3;
  const middle = Math.round(sides / 2);
  let distance = 0,
    previousPitch = 0,
    v = 0;
  // Parallel-transport the seam along a bent shoot so bark never flips at a fork.
  let lastSide: Vector3 | undefined, lastTangent: Vector3 | undefined;
  const turn = new Quaternion();
  for (let i = 0; i < path.length; i++) {
    const { p, radius, color } = path[i];
    const incoming = i
      ? p
          .clone()
          .sub(path[i - 1].p)
          .normalize()
      : new Vector3();
    const outgoing =
      i + 1 < path.length
        ? path[i + 1].p.clone().sub(p).normalize()
        : new Vector3();
    const tangent = incoming.add(outgoing).normalize();
    const side: Vector3 =
      lastSide && lastTangent
        ? lastSide
            .clone()
            .applyQuaternion(turn.setFromUnitVectors(lastTangent, tangent))
        : new Vector3().crossVectors(reference, tangent);
    lastTangent = tangent;
    if (side.lengthSq() < 1e-9)
      side.crossVectors(
        Math.abs(tangent.x) < 0.8 ? new Vector3(1, 0, 0) : new Vector3(0, 1, 0),
        tangent,
      );
    side.normalize();
    lastSide = side;
    const up = new Vector3().crossVectors(tangent, side);
    const girth = 2 * Math.PI * radius;
    const pitch =
      repeat === "oldwood"
        ? oldwoodTileSize(girth / 3)
        : repeat === "girth"
          ? girth
          : repeat;
    if (i) {
      const length = p.distanceTo(path[i - 1].p);
      v -= length / Math.max(0.12, (pitch + previousPitch) * 0.5);
      distance += length;
    }
    previousPitch = pitch;
    for (let j = 0; j <= sides; j++) {
      const a = (2 * Math.PI * j) / sides,
        n = side
          .clone()
          .multiplyScalar(Math.cos(a))
          .addScaledVector(up, Math.sin(a));
      // Small lengthwise flutes follow a mature shoot through its bends.
      const phase = 3 * a + 0.62 * distance;
      const r =
        repeat === "girth" ? radius * (1 + 0.035 * Math.cos(phase)) : radius;
      wood.position.push(p.x + n.x * r, p.y + n.y * r, p.z + n.z * r);
      if (repeat === "girth") {
        const slope = 0.105 * Math.sin(phase);
        n.addScaledVector(side, -Math.sin(a) * slope)
          .addScaledVector(up, Math.cos(a) * slope)
          .normalize();
      }
      wood.normal.push(n.x, n.y, n.z);
      // Return along the other side of the shoot. Both seams then meet even
      // when the whole twig carries less than one tile of the original bark.
      const u =
        repeat === "oldwood"
          ? 0.5 +
            (girth / (2 * pitch)) *
              ((j <= middle ? j / middle : (sides - j) / (sides - middle)) -
                0.5)
          : j / sides;
      wood.uv.push(u, v);
      if (color) wood.color.push(...color);
      if (i && j < sides) {
        const k = first + i * (sides + 1) + j,
          h = k - sides - 1;
        wood.indices.push(h, h + 1, k, k, h + 1, k + 1);
      }
    }
  }
  const last = first + (path.length - 1) * (sides + 1);
  if (repeat === "girth") {
    // A bank may expose the bottom face. Its planar chart is independent of
    // the cylindrical chart, whose V is constant around this cut.
    for (const [rim, k] of [
      [first, 0],
      [last, path.length - 1],
    ]) {
      const cap = wood.position.length / 3;
      const normal = path[k].p
        .clone()
        .sub(path[k === 0 ? 1 : k - 1].p)
        .normalize();
      for (let j = 0; j < sides; j++) {
        const offset = 3 * (rim + j),
          a = (2 * Math.PI * j) / sides;
        wood.position.push(
          wood.position[offset],
          wood.position[offset + 1],
          wood.position[offset + 2],
        );
        wood.normal.push(normal.x, normal.y, normal.z);
        if (path[k].color) wood.color.push(...path[k].color!);
        wood.uv.push(
          0.5 + Math.cos(a) / (2 * Math.PI),
          0.5 + Math.sin(a) / (2 * Math.PI),
        );
      }
      for (let j = 1; j < sides - 1; j++)
        wood.indices.push(cap, cap + (k ? j : j + 1), cap + (k ? j + 1 : j));
    }
    return;
  }
  for (let j = 1; j < sides - 1; j++) {
    wood.indices.push(
      first,
      first + j + 1,
      first + j,
      last,
      last + j,
      last + j + 1,
    );
  }
}
