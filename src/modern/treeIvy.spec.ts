import { Color, Euler, Matrix4, Quaternion, Vector2, Vector3 } from "three";
import { expect, it } from "vitest";
import { buildIvyGeometry, ivyVertexPosition, type IvyLeaf } from "./treeIvy";

const uprightLeaf: IvyLeaf = {
  base: new Vector3(),
  direction: new Vector3(0, 1, 0),
  face: new Vector3(0, 0, 1),
  length: 1,
  width: 1,
  pigment: new Color(),
};

function frontArea(
  a: Vector2 | Vector3,
  b: Vector2 | Vector3,
  c: Vector2 | Vector3,
) {
  return (b.y - a.y) * (c.x - a.x) - (b.x - a.x) * (c.y - a.y);
}

it("preserves the ivy outline as one consistently wound, hole-free surface", () => {
  const geometry = buildIvyGeometry([uprightLeaf], new Matrix4())!;
  const position = geometry.getAttribute("position");
  const uv = geometry.getAttribute("uv");
  const { array: indices } = geometry.index!;
  expect(uv.count).toBe(27);
  expect(indices).toHaveLength(30 * 3);
  expect(new Set(indices).size).toBe(uv.count);

  const points = Array.from(
    { length: uv.count },
    (_, i) => new Vector2(uv.getX(i), uv.getY(i)),
  );
  expect(new Set(points.map(({ x, y }) => `${x},${y}`)).size).toBe(uv.count);

  const originalRim = [
    [0.1, 0.44],
    [0.18, 0.89],
    [0.24, 1],
    [0.32, 0.75],
    [0.39, 0.64],
    [0.46, 0.71],
    [0.53, 0.81],
    [0.59, 0.64],
    [0.67, 0.51],
    [0.82, 0.28],
  ];
  const expectedOutline = [
    [0, 0],
    ...originalRim.map(([t, breadth]) => [-breadth, t]),
    [0, 1],
    ...originalRim.toReversed().map(([t, breadth]) => [breadth, t]),
  ].map(([x, y]) => {
    const index = points.findIndex(
      (p) => p.x === Math.fround(x) && p.y === Math.fround(y),
    );
    expect(index).toBeGreaterThanOrEqual(0);
    expect([
      position.getX(index),
      position.getY(index),
      position.getZ(index),
    ]).toEqual([Math.sign(x), Math.fround(y), Math.fround(Math.abs(x))]);
    return index;
  });
  const edgeKey = (a: number, b: number) =>
    `${Math.min(a, b)},${Math.max(a, b)}`;
  const remainingOutline = new Set(
    expectedOutline.map((a, i) =>
      edgeKey(a, expectedOutline[(i + 1) % expectedOutline.length]),
    ),
  );
  const edges = new Map<string, number[]>();
  for (let i = 0; i < indices.length; i += 3) {
    const [a, b, c] = indices.subarray(i, i + 3);
    expect(frontArea(points[a], points[b], points[c])).toBeGreaterThan(0);
    for (const [from, to] of [
      [a, b],
      [b, c],
      [c, a],
    ]) {
      const key = edgeKey(from, to);
      const uses = edges.get(key) ?? [];
      uses.push(from < to ? 1 : -1);
      edges.set(key, uses);
    }
  }
  for (const [edge, uses] of edges) {
    if (remainingOutline.delete(edge)) expect(uses).toHaveLength(1);
    else expect(uses.toSorted()).toEqual([-1, 1]);
  }
  expect(remainingOutline.size).toBe(0);
  geometry.dispose();
});

it("keeps every triangle front-facing over the full textured leaf deformation", () => {
  const geometry = buildIvyGeometry([uprightLeaf], new Matrix4())!;
  const anchor = geometry.getAttribute("ivyAnchor");
  const sag = geometry.getAttribute("ivySag");
  const { array: indices } = geometry.index!;
  const a = new Vector3(),
    b = new Vector3(),
    c = new Vector3();
  geometry.getAttribute("ivySide").setXYZ(0, 1, 0, 0);
  // Work in the normalized leaf plane. At aspect ratios of at least 0.39,
  // these sag limits cover all projections of gravity onto the leaf axes.
  const maxSideSag = 0.18 / 0.39;
  for (const sideSag of [-maxSideSag, maxSideSag])
    for (const forwardSag of [-0.18, 0.18]) {
      sag.setXYZ(0, sideSag, forwardSag, 0);
      for (let i = 0; i < indices.length; i += 3) {
        const area = (twist: number) => {
          anchor.setW(0, twist);
          return frontArea(
            ivyVertexPosition(geometry, 0, indices[i], a),
            ivyVertexPosition(geometry, 0, indices[i + 1], b),
            ivyVertexPosition(geometry, 0, indices[i + 2], c),
          );
        };
        // Area is affine in the sag components and quadratic in twist.
        // Test each sag corner and the minimum of its twist curve.
        const left = area(-1),
          center = area(0),
          right = area(1);
        expect(Math.min(left, center, right)).toBeGreaterThan(0);
        const quadratic = (right + left) / 2 - center;
        const linear = (right - left) / 2;
        const stationary = -linear / (2 * quadratic);
        if (quadratic > 0 && Math.abs(stationary) < 1)
          expect(area(stationary)).toBeGreaterThan(0);
      }
    }
  geometry.dispose();
});

it("reconstructs the original ivy profile in both trunk and world space", () => {
  const trunkToWorld = new Matrix4().compose(
    new Vector3(225, 15, -180),
    new Quaternion().setFromEuler(new Euler(0.17, -0.45, 0.14)),
    new Vector3(1.5, 0.8, 1.2),
  );
  const leaves: IvyLeaf[] = [
    {
      base: new Vector3(224.5, 16.9, -179.9),
      direction: new Vector3(0.3, -0.2, 0.8),
      face: new Vector3(-0.17, 0.7, 0.35),
      length: 0.31,
      width: 0.14,
      pigment: new Color(0.37, 0.49, 0.29),
    },
    {
      base: new Vector3(226.4, 17.5, -178.7),
      direction: new Vector3(0.7, 0.11, -0.9),
      face: new Vector3(-0.26, 0.6, 0.13),
      length: 0.48,
      width: 0.19,
      pigment: new Color(0.24, 0.42, 0.19),
    },
  ];
  const geometry = buildIvyGeometry(leaves, trunkToWorld.clone().invert())!;
  expect(geometry.instanceCount).toBe(2);
  const profile = geometry.getAttribute("position");
  const uv = geometry.getAttribute("uv");
  expect(profile.count).toBe(27);
  for (const [i, leaf] of leaves.entries()) {
    const axis = leaf.direction.clone().normalize();
    const side = leaf.face.clone().cross(axis).normalize();
    const normal = axis.clone().cross(side).normalize();
    const twist = Math.sin(1.7 * leaf.base.x + 1.4 * leaf.base.z);
    for (let v = 0; v < profile.count; v++) {
      const s = profile.getX(v),
        t = profile.getY(v),
        breadth = profile.getZ(v);
      const lobe = Math.exp(-(((t - 0.22) / 0.14) ** 2)) * Math.abs(s);
      const baked = leaf.base
        .clone()
        .addScaledVector(axis, t * leaf.length)
        .addScaledVector(side, s * breadth * leaf.width)
        .addScaledVector(
          normal,
          leaf.width *
            (0.22 * Math.sin(Math.PI * t) - 0.26 * Math.abs(s) * breadth),
        )
        .addScaledVector(
          axis,
          -0.2 * leaf.length * lobe * (1 + 0.18 * s * twist),
        )
        .addScaledVector(side, 0.1 * leaf.width * twist * t * t)
        .addScaledVector(normal, 0.16 * leaf.width * twist * s * breadth * t);
      baked.y -= leaf.length * 0.18 * t * t;
      const local = ivyVertexPosition(geometry, i, v);
      expect(geometry.boundingBox!.containsPoint(local)).toBe(true);
      expect(local.applyMatrix4(trunkToWorld).distanceTo(baked)).toBeLessThan(
        0.000001,
      );
      expect(uv.getX(v)).toBe(s * breadth);
      expect(uv.getY(v)).toBe(t);
    }
  }
  geometry.dispose();
});
