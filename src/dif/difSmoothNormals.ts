import { BufferAttribute, Vector3, type BufferGeometry } from "three";
import { DIFSurfaceFlags, type DIFInterior, type DIFSurface } from "./dif";
import {
  DEFAULT_FACE_SMOOTHING_ANGLE,
  MAX_FACE_SMOOTHING_ANGLE,
  MAX_ROCK_EDGE_ANGLE,
  MIN_SMOOTHING_ANGLE,
} from "../graphicsSettings";

const positionPrecision = 10_000;
const coplanarDot = Math.cos(Math.PI / 180);
const oppositeTurnDot = -Math.cos((18 * Math.PI) / 180);
const boundaryFlags = DIFSurfaceFlags.OutsideVisible | DIFSurfaceFlags.Detail;

interface Face {
  surface: DIFSurface;
  normal: Vector3;
  firstCorner: number;
  bends: Bend[];
}

interface HalfEdge {
  face: Face;
  from: number;
  to: number;
  fromCorner: number;
  toCorner: number;
}

type Edge = [HalfEdge, HalfEdge];

interface Bend {
  edge: Edge;
  turn: Vector3;
}

type RockEdges = Map<DIFSurface, [number, number][]>;

/** Rendered surfaces use strips. Their outline is the odd indices forward
 * along one side, then the even indices in reverse along the other side. */
export function boundaryCorners(count: number): number[] {
  const order = [0];
  for (let i = 1; i < count; i += 2) order.push(i);
  for (let i = (count - 1) & ~1; i > 0; i -= 2) order.push(i);
  return order;
}

/** Infer shading continuity across shared edges up to `maxAngle` degrees.
 * Independent vertices retain each face's texture and lightmap coordinates. */
export function computeDIFSmoothNormals(
  interior: DIFInterior,
  maxAngle = DEFAULT_FACE_SMOOTHING_ANGLE,
  shape: "building" | "rock" | "rockCoverage" = "building",
  rockEdges?: RockEdges,
): ReadonlyMap<DIFSurface, Float32Array> {
  const smoothed = new Map<DIFSurface, Float32Array>();
  if (interior.surfaces.length < (shape === "building" ? 3 : 2))
    return smoothed;
  const limit =
    shape === "rock" ? MAX_ROCK_EDGE_ANGLE : MAX_FACE_SMOOTHING_ANGLE;
  const angle = Number.isFinite(maxAngle)
    ? Math.max(MIN_SMOOTHING_ANGLE, Math.min(maxAngle, limit))
    : DEFAULT_FACE_SMOOTHING_ANGLE;
  // A bend exactly at the limit can round to either side of the dot cutoff.
  // Surface deposits and broad texture projection span hard lighting creases.
  const minBendDot =
    shape === "rockCoverage" ? -1 : Math.cos((angle * Math.PI) / 180) - 1e-12;

  // BSP splits may duplicate point IDs. Use coincident positions to match
  // full edges, while corner-only contacts and unsplit T-junctions stay hard.
  const pointPositions = new Map<string, number>();
  const pointIds = interior.points.map(([x, y, z], index) => {
    const key = `${Math.round(x * positionPrecision)},${Math.round(y * positionPrecision)},${Math.round(z * positionPrecision)}`;
    const existing = pointPositions.get(key);
    if (existing !== undefined) return existing;
    pointPositions.set(key, index);
    return index;
  });
  const points = interior.points.length;
  const edges = new Map<number, HalfEdge[]>();
  const faces: Face[] = [];
  let cornerCount = 0;
  for (const surface of interior.surfaces) {
    const { windingStart, windingCount, planeIndex } = surface;
    const plane = interior.planes[planeIndex & 0x7fff];
    const normal = new Vector3().fromArray(interior.normals[plane.normalIndex]);
    normal.normalize();
    if (!normal.lengthSq()) continue;
    if (planeIndex & 0x8000) normal.negate();
    const face: Face = {
      surface,
      normal,
      firstCorner: cornerCount,
      bends: [],
    };
    cornerCount += windingCount;
    faces.push(face);
    const order = boundaryCorners(windingCount);
    for (let i = 0; i < order.length; i++) {
      const fromCorner = order[i];
      const toCorner = order[(i + 1) % order.length];
      const from = pointIds[interior.windings[windingStart + fromCorner]];
      const to = pointIds[interior.windings[windingStart + toCorner]];
      if (from === to) continue;
      const key = Math.min(from, to) * points + Math.max(from, to);
      const half = { face, from, to, fromCorner, toCorner };
      const incident = edges.get(key);
      if (incident) incident.push(half);
      else edges.set(key, [half]);
    }
  }

  const coplanar: Edge[] = [];
  const curved = new Set<Edge>();
  for (const incident of edges.values()) {
    if (incident.length !== 2) continue;
    const [a, b] = incident;
    if (a.face === b.face || a.from !== b.to) continue;
    const x = a.face;
    const y = b.face;
    if ((x.surface.flags ^ y.surface.flags) & boundaryFlags) continue;
    const dot = x.normal.dot(y.normal);
    if (dot < minBendDot) continue;
    const edge: Edge = [a, b];
    if (dot >= coplanarDot) {
      // A planar texture change within a curve should see a consistent
      // normal on both sides, even if each band has different lighting UVs.
      coplanar.push(edge);
    } else if (shape !== "building") {
      // Rock facets meet along irregular axes. The crease angle still
      // protects a fracture, including where two painted strata meet.
      curved.add(edge);
    } else if (x.surface.textureIndex === y.surface.textureIndex) {
      const turn = new Vector3().crossVectors(x.normal, y.normal).normalize();
      x.bends.push({ edge, turn });
      y.bends.push({ edge, turn: turn.clone().negate() });
    }
  }

  // A qualifying bend belongs to a run of at least three faces continuing
  // around a common axis. An isolated crease or an alternating fold does not.
  for (const { bends } of faces) {
    for (const [i, a] of bends.entries()) {
      for (let j = 0; j < i; j++) {
        const b = bends[j];
        if (a.turn.dot(b.turn) > oppositeTurnDot) continue;
        curved.add(a.edge);
        curved.add(b.edge);
      }
    }
  }
  if (curved.size === 0) return smoothed;

  // Join matching corners through the approved edges. The separate groups
  // at a position keep nearby surfaces and genuinely sharp joins independent.
  const groups = Int32Array.from({ length: cornerCount }, (_, i) => i);
  const find = (corner: number) => {
    while (groups[corner] !== corner) {
      groups[corner] = groups[groups[corner]];
      corner = groups[corner];
    }
    return corner;
  };
  const connect = ([a, b]: Edge) => {
    groups[find(a.face.firstCorner + a.fromCorner)] = find(
      b.face.firstCorner + b.toCorner,
    );
    groups[find(a.face.firstCorner + a.toCorner)] = find(
      b.face.firstCorner + b.fromCorner,
    );
  };
  for (const edge of curved) {
    connect(edge);
    if (rockEdges) {
      for (const { face, fromCorner, toCorner } of edge) {
        let list = rockEdges.get(face.surface);
        if (!list) {
          list = [];
          rockEdges.set(face.surface, list);
        }
        list.push([fromCorner, toCorner]);
      }
    }
  }
  for (const edge of coplanar) connect(edge);
  const sums = new Map<number, Vector3>();
  for (const [a] of curved) {
    sums.set(find(a.face.firstCorner + a.fromCorner), new Vector3());
    sums.set(find(a.face.firstCorner + a.toCorner), new Vector3());
  }

  const start = new Vector3();
  const previous = new Vector3();
  const next = new Vector3();
  for (const face of faces) {
    const { surface, firstCorner, normal } = face;
    const order = boundaryCorners(surface.windingCount);
    const pointAt = (i: number) =>
      interior.points[interior.windings[surface.windingStart + order[i]]];
    for (let i = 0; i < order.length; i++) {
      const sum = sums.get(find(firstCorner + order[i]));
      if (!sum) continue;
      start.fromArray(pointAt(i));
      previous
        .fromArray(pointAt((i + order.length - 1) % order.length))
        .sub(start);
      next.fromArray(pointAt((i + 1) % order.length)).sub(start);
      sum.addScaledVector(normal, previous.angleTo(next));
    }
  }
  for (const sum of sums.values()) sum.normalize();

  for (const { surface, firstCorner, normal } of faces) {
    let output: Float32Array | undefined;
    for (let i = 0; i < surface.windingCount; i++) {
      const sum = sums.get(find(firstCorner + i));
      if (!sum?.lengthSq()) continue;
      if (!output) {
        output = new Float32Array(surface.windingCount * 3);
        for (let j = 0; j < surface.windingCount; j++)
          normal.toArray(output, j * 3);
        smoothed.set(surface, output);
      }
      sum.toArray(output, i * 3);
    }
  }
  return smoothed;
}

/** Each field is zero at its crease and one at the polygon centroid.
 * Its gradient lets the vertex shader convert the width to world metres
 * separately for every edge, even on a nonuniformly scaled rock. */
export function writeRockEdgeBands(
  geometry: BufferGeometry,
  surfaces: readonly DIFSurface[],
  edges: RockEdges,
) {
  const position = geometry.getAttribute("position"),
    normal = geometry.getAttribute("normal");
  const slots = surfaces.reduce(
    (n, s) => Math.max(n, edges.get(s)?.length ?? 0),
    0,
  );
  geometry.userData.rockEdgeSlots = slots;
  if (!slots) return;
  const start = new Vector3(),
    gradient = new Vector3(),
    point = new Vector3(),
    centre = new Vector3();
  const attributes: BufferAttribute[] = [];
  for (let i = 0; i < slots; i++) {
    const key = "difRockEdge" + i;
    let attribute = geometry.getAttribute(key) as BufferAttribute | undefined;
    if (!attribute) {
      attribute = new BufferAttribute(new Float32Array(position.count * 4), 4);
      geometry.setAttribute(key, attribute);
    }
    attributes.push(attribute);
  }
  let base = 0;
  for (const surface of surfaces) {
    const count = surface.windingCount,
      sides = edges.get(surface);
    centre.set(0, 0, 0);
    for (let j = 0; j < count; j++)
      centre.add(point.fromBufferAttribute(position, base + j));
    centre.divideScalar(count);
    for (const [i, attribute] of attributes.entries()) {
      const side = sides?.[i];
      gradient.set(0, 0, 0);
      if (side) {
        start.fromBufferAttribute(position, base + side[0]);
        gradient
          .fromBufferAttribute(position, base + side[1])
          .sub(start)
          .cross(point.fromBufferAttribute(normal, base));
        const height = gradient.dot(point.copy(centre).sub(start));
        if (Math.abs(height) > 1e-12) gradient.divideScalar(height);
        else gradient.set(0, 0, 0);
      }
      const valid = gradient.lengthSq() > 0;
      for (let j = 0; j < count; j++) {
        const distance = valid
          ? gradient.dot(
              point.fromBufferAttribute(position, base + j).sub(start),
            )
          : 1;
        attribute.setXYZW(
          base + j,
          gradient.x,
          gradient.y,
          gradient.z,
          Math.max(0, distance),
        );
      }
    }
    base += count;
  }
  for (const attribute of attributes) attribute.needsUpdate = true;
}
