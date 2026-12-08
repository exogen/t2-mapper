import { expect, it } from "vitest";
import {
  BufferAttribute,
  BufferGeometry,
  Matrix3,
  Matrix4,
  Vector3,
} from "three";
import { DIFSurfaceFlags, parseDIF, type DIFSurface } from "./dif";
import {
  computeDIFSmoothNormals,
  writeRockEdgeBands,
} from "./difSmoothNormals";
import { installDIFRockSeams } from "./difRockSeams";
import { createDIFTestBuffer } from "./difTestFixtures";

function fixture() {
  const { buffer } = createDIFTestBuffer();
  const interior = parseDIF(buffer).interiors[0];
  const [template] = interior.surfaces;
  interior.surfaces = [];
  interior.points = [];
  interior.windings = [];
  interior.planes = [];
  interior.normals = [];
  const radial = (angle: number) => {
    const radians = (angle * Math.PI) / 180;
    return [Math.cos(radians), Math.sin(radians)] as const;
  };

  function panel(
    from: number,
    to: number,
    { bottom = 0, material = 0, flags = DIFSurfaceFlags.OutsideVisible } = {},
  ) {
    const [x, y] = radial((from + to) / 2);
    const windingStart = interior.windings.length;
    const planeIndex = interior.planes.length;
    interior.planes.push({ normalIndex: planeIndex, distance: 0 });
    interior.normals.push([x, y, 0]);
    // Each face uses its own IDs for shared positions, like a split DIF.
    for (const angle of [from, to]) {
      for (const z of [bottom, bottom + 1]) {
        interior.windings.push(interior.points.length);
        interior.points.push([...radial(angle), z]);
      }
    }
    const surface: DIFSurface = {
      ...template,
      windingStart,
      windingCount: 4,
      planeIndex,
      textureIndex: material,
      flags,
    };
    interior.surfaces.push(surface);
    return surface;
  }

  return { interior, panel };
}

it.each([
  { offset: 0.25, angle: 30, material: 0, blend: true },
  { offset: 1, angle: 30, material: 0, blend: false },
  { offset: 0.25, angle: 150, material: 0, blend: true },
  { offset: 0.25, angle: 329, material: 0, blend: true },
  { offset: 0.25, angle: 30, material: 1, blend: false },
])(
  "selects and unfolds stock rock charts for %o",
  ({ offset, angle, material, blend }) => {
    const { interior, panel } = fixture();
    const a = panel(-30, 0),
      b = panel(0, angle, { material });
    a.texGenIndex = 0;
    b.texGenIndex = 1;
    interior.texGen = [
      [
        [1, 0, 0, 0],
        [0, 0, 1, 0],
      ],
      [
        [1, 0, 0, offset],
        [0, 0, 1, 0],
      ],
    ];
    const geometry = new BufferGeometry();
    geometry.setAttribute(
      "position",
      new BufferAttribute(new Float32Array(8 * 3), 3),
    );
    installDIFRockSeams(interior, [[a, b]], [{ geometry }]);
    const coverage = geometry.getAttribute("difRockCoverageNormal");
    for (const read of ["getX", "getY", "getZ"] as const) {
      expect(coverage[read](2)).toBe(coverage[read](4));
      expect(coverage[read](3)).toBe(coverage[read](5));
    }
    const chart = geometry.getAttribute("difRockChart0");
    if (blend) {
      // Both edges are at x=1 in the fixture. Each face borrows the opposite
      // chart there, while both of its remote corners lie outside the strip.
      for (const [i, u] of [
        [2, 1 + offset],
        [4, 1],
      ]) {
        expect(chart.getX(i)).toBeCloseTo(u);
        expect(chart.getY(i + 1)).toBe(1);
        expect(chart.getZ(i)).toBeCloseTo(0);
        expect(chart.getZ(i + 1)).toBeCloseTo(0);
      }
      expect(chart.getZ(0)).toBeGreaterThan(1);
      expect(chart.getZ(7)).toBeGreaterThan(1);
    } else {
      for (let i = 0; i < chart.count; i++) expect(chart.getZ(i)).toBe(1);
    }
  },
);

it("matches the corner normals of a 30-degree curved run across split IDs and lightmaps", () => {
  const { interior, panel } = fixture();
  const first = panel(-45, -15);
  const middle = panel(-15, 15);
  const last = panel(15, 45);
  const corner = panel(45, 120);
  interior.normalLightMapIndices = Uint8Array.of(1, 2, 3, 4);
  // Preserve the signed normal convention used by the stock brush planes.
  middle.planeIndex |= 0x8000;
  interior.normals[1] = [-1, 0, 0];
  const smooth = computeDIFSmoothNormals(interior);
  expect(smooth.size).toBe(3);
  expect(smooth.get(first)?.slice(6)).toEqual(smooth.get(middle)?.slice(0, 6));
  expect(smooth.get(middle)?.slice(6)).toEqual(smooth.get(last)?.slice(0, 6));
  const center = smooth.get(middle)!;
  expect(center[0]).toBeCloseTo(Math.cos(Math.PI / 12));
  expect(center[1]).toBeCloseTo(-Math.sin(Math.PI / 12));
  expect(center[7]).toBeCloseTo(Math.sin(Math.PI / 12));
  expect(smooth.get(last)![7]).toBeCloseTo(0.5);
  expect(smooth.has(corner)).toBe(false);
});

it("includes a 30-degree run at the angle limit", () => {
  const { interior, panel } = fixture();
  panel(-45, -15);
  panel(-15, 15);
  panel(15, 45);
  expect(computeDIFSmoothNormals(interior, 29).size).toBe(0);
  expect(computeDIFSmoothNormals(interior, 30).size).toBe(3);
});

it("includes wider bends at higher limits while retaining right-angle corners", () => {
  const { interior, panel } = fixture();
  panel(-67.5, -22.5);
  const middle = panel(-22.5, 22.5);
  const third = panel(22.5, 67.5);
  const corner = panel(67.5, 202.5);
  expect(computeDIFSmoothNormals(interior).size).toBe(0);
  const smooth = computeDIFSmoothNormals(interior, 60);
  expect(smooth.size).toBe(3);
  expect(smooth.get(middle)?.slice(6)).toEqual(smooth.get(third)?.slice(0, 6));
  expect(smooth.has(corner)).toBe(false);
});

it.each([{ material: 1 }, { flags: DIFSurfaceFlags.Detail }])(
  "keeps a material or visibility boundary and a lone bend hard",
  (barrier) => {
    const { interior, panel } = fixture();
    panel(-45, -15);
    panel(-15, 15);
    panel(15, 45, barrier);
    expect(computeDIFSmoothNormals(interior).size).toBe(0);
  },
);

it("continues shading across a coplanar material seam at the edge of a curved band", () => {
  const { interior, panel } = fixture();
  panel(-45, -15);
  const middle = panel(-15, 15);
  panel(15, 45);
  const upper = panel(-15, 15, { bottom: 1, material: 1 });
  const smooth = computeDIFSmoothNormals(interior);
  expect(smooth.get(upper)?.slice(0, 3)).toEqual(
    smooth.get(middle)?.slice(3, 6),
  );
  expect(smooth.get(upper)?.slice(6, 9)).toEqual(smooth.get(middle)?.slice(9));
  expect(smooth.get(upper)?.slice(3, 6)).toEqual(Float32Array.of(1, 0, 0));
});

it("rounds an isolated shallow rock bend across paint changes and keeps a fractured edge sharp", () => {
  const { interior, panel } = fixture();
  const first = panel(-30, 0);
  const second = panel(0, 30, { material: 1 });
  const fracture = panel(30, 150, { material: 1 });
  const smooth = computeDIFSmoothNormals(interior, 36, "rock");
  expect(smooth.get(first)?.slice(6)).toEqual(smooth.get(second)?.slice(0, 6));
  expect(smooth.get(first)?.[6]).toBeCloseTo(1);
  expect(smooth.has(fracture)).toBe(false);
});

it.each([79, 90, 150, 179])(
  "includes a %d-degree rock ridge at its angle limit",
  (angle) => {
    const { interior, panel } = fixture();
    const left = panel(-angle, 0);
    const right = panel(0, angle);
    const edges = new Map<DIFSurface, [number, number][]>();
    expect(
      computeDIFSmoothNormals(interior, angle - 1, "rock", edges).size,
    ).toBe(0);
    expect(edges.size).toBe(0);
    const normals = computeDIFSmoothNormals(interior, angle, "rock", edges);
    expect(edges.get(left)).toHaveLength(1);
    expect(edges.get(right)).toHaveLength(1);
    expect(normals.get(left)?.slice(6)).toEqual(
      normals.get(right)?.slice(0, 6),
    );
    expect(normals.get(left)?.[6]).toBeCloseTo(1);
  },
);

it("measures a rock band across a scaled face and ignores sharp and open edges", () => {
  const { interior, panel } = fixture();
  panel(-30, 0);
  panel(0, 30, { material: 1 });
  panel(30, 150);
  const geometry = new BufferGeometry();
  const positions = new BufferAttribute(
    new Float32Array(interior.points.flat()),
    3,
  );
  // Rotate the fixture out of its vertical plane before stretching it, so
  // the surface normal and its gradient both change under the normal matrix.
  const rotation = new Matrix4().makeRotationX(0.7);
  positions.applyMatrix4(rotation);
  const normals = new BufferAttribute(
    new Float32Array(
      interior.surfaces.flatMap((s, i) =>
        Array.from(
          { length: s.windingCount },
          () => interior.normals[i],
        ).flat(),
      ),
    ),
    3,
  );
  normals.applyNormalMatrix(new Matrix3().getNormalMatrix(rotation));
  geometry.setAttribute("position", positions);
  geometry.setAttribute("normal", normals);
  const edges = new Map<DIFSurface, [number, number][]>();
  computeDIFSmoothNormals(interior, 36, "rock", edges);
  writeRockEdgeBands(geometry, interior.surfaces, edges);
  expect(geometry.userData.rockEdgeSlots).toBe(1);
  const field = geometry.getAttribute("difRockEdge0");
  for (const j of [2, 3, 4, 5]) expect(field.getW(j)).toBeCloseTo(0);
  for (const j of [0, 1, 6, 7]) expect(field.getW(j)).toBeCloseTo(2);
  for (const j of [8, 9, 10, 11]) {
    expect(new Vector3().fromBufferAttribute(field, j).lengthSq()).toBe(0);
    expect(field.getW(j)).toBe(1);
  }
  const scale = new Matrix4().makeScale(3, 0.7, 1.5);
  const transform = new Matrix3().getNormalMatrix(scale);
  const face = new Vector3()
    .fromBufferAttribute(normals, 0)
    .applyNormalMatrix(transform);
  const gradient = new Vector3()
    .fromBufferAttribute(field, 0)
    .applyMatrix3(transform);
  gradient.addScaledVector(face, -face.dot(gradient));
  const pt = (j: number) =>
    new Vector3().fromBufferAttribute(positions, j).applyMatrix4(scale);
  const edge = pt(3).sub(pt(2)).normalize();
  const across = pt(0).sub(pt(2)).cross(edge).length();
  expect(field.getW(0) / gradient.length()).toBeCloseTo(across);
  edges.clear();
  computeDIFSmoothNormals(interior, 15, "rock", edges);
  writeRockEdgeBands(geometry, interior.surfaces, edges);
  expect(geometry.userData.rockEdgeSlots).toBe(0);
  expect(geometry.getAttribute("difRockEdge0")).toBe(field);
});
