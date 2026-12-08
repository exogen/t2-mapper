import { BufferAttribute, Vector2, Vector3, type BufferGeometry } from "three";
import { DIFSurfaceFlags, type DIFInterior, type DIFSurface } from "./dif";
import { boundaryCorners, computeDIFSmoothNormals } from "./difSmoothNormals";

interface Face {
  surface: DIFSurface;
  points: Vector3[];
  normal: Vector3;
  uvAt(p: Vector3): Vector2;
  charts: Float32Array[];
}
interface Side {
  face: Face;
  a: Vector3;
  b: Vector3;
  from: string;
}

const pointKey = (p: Vector3) =>
  p
    .toArray()
    .map((x) => Math.round(x * 10000))
    .join(",");

/** Unfold the neighbouring chart around the hinge. At either edge endpoint
 * this returns the exact adjacent UV, including its offset and orientation. */
function addChart({ face, a, b }: Side, neighbour: Face) {
  const along = b.clone().sub(a).normalize();
  const across = new Vector3().crossVectors(face.normal, along).normalize();
  const neighbourAcross = new Vector3()
    .crossVectors(neighbour.normal, along)
    .normalize();
  const offsets = face.points.map((p) => p.clone().sub(a));
  const distances = offsets.map((offset) => Math.abs(offset.dot(across)));
  const rate = face.uvAt(a.clone().add(across)).distanceTo(face.uvAt(a));
  const width = Math.min(
    6 / (256 * Math.max(rate, 1e-6)),
    0.15 * Math.max(...distances),
  );
  const chart = new Float32Array(face.points.length * 3);
  offsets.forEach((offset, i) => {
    // Keep the shared edge fixed even when the two normals point in opposite directions.
    const unfolded = a
      .clone()
      .addScaledVector(along, offset.dot(along))
      .addScaledVector(neighbourAcross, offset.dot(across));
    neighbour.uvAt(unfolded).toArray(chart, 3 * i);
    chart[3 * i + 2] = distances[i] / Math.max(width, 1e-6);
  });
  face.charts.push(chart);
}

/** Derive narrow, same-material blend strips once per rock model. Only
 * separate position/UV charts on a two-sided manifold edge are candidates. */
export function installDIFRockSeams(
  interior: DIFInterior,
  batches: readonly DIFSurface[][],
  meshes: readonly { geometry: BufferGeometry }[],
) {
  const points = interior.points.map((p) => new Vector3(...p));
  const keys = points.map(pointKey);
  const edges = new Map<string, Side[]>();
  const faces = new Map<DIFSurface, Face>();
  for (const surface of interior.surfaces) {
    const plane = interior.planes[surface.planeIndex & 0x7fff];
    const normal = new Vector3(
      ...interior.normals[plane.normalIndex],
    ).normalize();
    if (surface.planeIndex & 0x8000) normal.negate();
    const [u, v] = interior.texGen[surface.texGenIndex];
    const ids = interior.windings.slice(
      surface.windingStart,
      surface.windingStart + surface.windingCount,
    );
    const face: Face = {
      surface,
      points: ids.map((id) => points[id]),
      normal,
      charts: [],
      uvAt: (p) =>
        new Vector2(
          p.x * u[0] + p.y * u[1] + p.z * u[2] + u[3],
          p.x * v[0] + p.y * v[1] + p.z * v[2] + v[3],
        ),
    };
    faces.set(surface, face);
    const outline = boundaryCorners(ids.length);
    for (const [i, corner] of outline.entries()) {
      const a = ids[corner],
        b = ids[outline[(i + 1) % outline.length]];
      const from = keys[a],
        to = keys[b];
      if (from === to) continue;
      const name = from < to ? from + ":" + to : to + ":" + from;
      const side = { face, a: points[a], b: points[b], from };
      const pair = edges.get(name);
      if (pair) pair.push(side);
      else edges.set(name, [side]);
    }
  }
  for (const pair of edges.values()) {
    if (pair.length !== 2) continue;
    const [a, b] = pair,
      x = a.face,
      y = b.face;
    if (
      a.from === b.from ||
      x.surface.textureIndex !== y.surface.textureIndex ||
      (x.surface.flags ^ y.surface.flags) & DIFSurfaceFlags.OutsideVisible
    )
      continue;
    // A constant whole-tile offset is seamless. Different integer offsets at
    // the two ends still indicate a scale or direction jump along the edge.
    const d0 = x.uvAt(a.a).sub(y.uvAt(a.a)),
      d1 = x.uvAt(a.b).sub(y.uvAt(a.b));
    const wrap = d0.clone().add(d1).multiplyScalar(0.5).round();
    const gap = Math.max(d0.sub(wrap).length(), d1.sub(wrap).length());
    if (gap <= 2 / 256) continue;
    // Three slots cover every eligible face in the stock rock set. Admit
    // both sides together if a later asset ever exceeds that budget.
    if (x.charts.length === 3 || y.charts.length === 3) continue;
    addChart(a, y);
    addChart(b, x);
  }
  const coverageNormals = computeDIFSmoothNormals(
    interior,
    undefined,
    "rockCoverage",
  );
  for (const [i, surfaces] of batches.entries()) {
    const geometry = meshes[i].geometry,
      count = geometry.getAttribute("position").count;
    const direction = new BufferAttribute(new Int8Array(count * 3), 3, true);
    let corner = 0;
    for (const surface of surfaces) {
      const smooth = coverageNormals.get(surface);
      const flat = faces.get(surface)!.normal;
      // Same Torque-to-Three axis order as the rendered face normals.
      for (let j = 0; j < surface.windingCount; j++) {
        direction.setXYZ(
          corner++,
          smooth?.[3 * j + 1] ?? flat.y,
          smooth?.[3 * j + 2] ?? flat.z,
          smooth?.[3 * j] ?? flat.x,
        );
      }
    }
    geometry.setAttribute("difRockCoverageNormal", direction);
    for (let slot = 0; slot < 3; slot++) {
      const data = new Float32Array(count * 3);
      let base = 0;
      for (const surface of surfaces) {
        const chart = faces.get(surface)!.charts[slot];
        if (chart) data.set(chart, 3 * base);
        else
          for (let j = 0; j < surface.windingCount; j++)
            data[(base + j) * 3 + 2] = 1;
        base += surface.windingCount;
      }
      geometry.setAttribute(
        `difRockChart${slot}`,
        new BufferAttribute(data, 3),
      );
    }
  }
}
