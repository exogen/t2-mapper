import { MathUtils, Vector3 } from "three";
import type { WoodPoint } from "./treeGeometry";
import type { DTSMeshData } from "../dts/dtsTypes";
import { treeGrowth, type Trail } from "./treeGrowth";
type Profile = (y: number) => {
  x: number;
  z: number;
  radius(x: number, z: number, nx: number, nz: number, inset?: number): number;
};
export type Knot = WoodPoint & { bearing: number; key: boolean };
export type Vine = { points: Knot[]; primary: boolean };
const growth = new WeakMap<DTSMeshData, Vine[]>();

function atHeight(vine: Vine, y: number) {
  const knots = vine.points;
  if (y < knots[0].p.y || y > knots[knots.length - 1].p.y) return;
  let lo = 0,
    hi = knots.length - 1;
  while (hi - lo > 1) {
    const i = (hi + lo) >> 1;
    if (knots[i].p.y <= y) lo = i;
    else hi = i;
  }
  const a = knots[lo],
    b = knots[hi],
    t = (y - a.p.y) / (b.p.y - a.p.y);
  return {
    p: a.p.clone().lerp(b.p, t),
    radius: MathUtils.lerp(a.radius, b.radius, t),
    bearing: MathUtils.lerp(a.bearing, b.bearing, t),
  };
}

function bearingAt(bends: Trail["bends"], y: number) {
  const last = bends.length - 1;
  let j = 0;
  while (j < last - 1 && bends[j + 1][0] < y) j++;
  const [ay, a] = bends[j],
    [by, b] = bends[j + 1];
  const span = by - ay,
    u = (y - ay) / span;
  // Hermite interpolation through unequal-height bends. Zero the tangent at a
  // reversal so a hooked stem turns smoothly without overshooting its support.
  function slope(i: number) {
    const prev = bends[Math.max(0, i - 1)],
      next = bends[Math.min(last, i + 1)];
    if (
      i > 0 &&
      i < last &&
      (bends[i][1] - prev[1]) * (next[1] - bends[i][1]) <= 0
    )
      return 0;
    return (next[1] - prev[1]) / (next[0] - prev[0]);
  }
  return MathUtils.degToRad(
    MathUtils.lerp(a, b, u * u * (3 - 2 * u)) +
      span * u * (1 - u) * ((1 - u) * slope(j) - u * slope(j + 1)),
  );
}

export function treeClimbers(source: DTSMeshData, profile: Profile): Vine[] {
  const cached = growth.get(source);
  if (cached) return cached;
  const recipe = treeGrowth(source);
  if (!recipe) return [];
  const { trails, runner } = recipe;
  const vines: Vine[] = [];
  for (const [index, trail] of trails.entries()) {
    const start = trail.bends[0][0],
      end = trail.bends.at(-1)![0];
    const parent = trail.parent === undefined ? undefined : vines[trail.parent];
    const joint = parent && atHeight(parent, start);
    const stations = new Set(trail.bends.map(([y]) => y));
    for (const child of trails)
      if (child.parent === index) stations.add(child.bends[0][0]);
    const heights = [...stations].sort((a, b) => a - b);
    const points: Knot[] = [];
    // Each LOD samples the same centerlines and retains the exact fork stations.
    for (let k = 0; k < heights.length; k++) {
      const a = heights[k],
        b = heights[k + 1] ?? a;
      const steps = Math.max(1, Math.ceil((b - a) / 0.23));
      for (let i = 0; i < steps; i++) {
        const y = MathUtils.lerp(a, b, i / steps),
          t = (y - start) / (end - start);
        const bearing = (joint?.bearing ?? 0) + bearingAt(trail.bends, y);
        const x = Math.cos(bearing),
          z = Math.sin(bearing),
          ring = profile(y);
        const native = ring.radius(ring.x, ring.z, x, z);
        const heel = 1 + 0.55 * MathUtils.clamp(y, -0.65, 0);
        const radius =
          trail.radius *
          (1 - 0.62 * t) *
          (1 - 0.84 * MathUtils.smoothstep(t, 0.77, 1)) *
          heel;
        const aboveFoot = MathUtils.smoothstep(y, 1.1, 2.5);
        const proud =
          Math.min(0.105 * native, radius * (joint ? 1.4 : 0.88)) * aboveFoot;
        // Ease over a polygon corner along the direction of growth. The
        // stem stays round as it traverses the hard stock cross section.
        const inset = radius / heel - proud;
        const support = (a: number) =>
          ring.radius(ring.x, ring.z, Math.cos(a), Math.sin(a), inset);
        const mid = support(bearing),
          eased =
            0.5 *
            (support(bearing - 0.22) + support(bearing + 0.22)) *
            Math.cos(0.22);
        const center = heel * Math.min(mid, MathUtils.lerp(mid, eased, 0.72));
        const p = new Vector3(ring.x + x * center, y, ring.z + z * center);
        if (parent && y - start < 0.65) {
          const junction = atHeight(parent, y)!;
          p.lerp(junction.p, 1 - MathUtils.smoothstep(y - start, 0, 0.65));
        }
        // Tips narrow onto the host. A cut end suspended beside the bark is
        // conspicuous against sky when the camera passes the trunk.
        p.addScaledVector(
          new Vector3(x, 0, z),
          -0.07 * native * MathUtils.smoothstep(t, 0.87, 1),
        );
        const warm = joint ? 0.06 + 0.025 * Math.sin(index) : 0;
        points.push({
          p,
          radius,
          bearing,
          key: i === 0,
          color: [
            1.04 + warm + 0.05 * t,
            1.01 + 0.04 * t,
            1.01 - warm + 0.04 * t,
          ],
        });
      }
    }
    vines.push({ points, primary: !joint });
  }
  // A younger shoot follows the shoulder of an old runner for a few metres.
  // It emerges from a fork, crosses the exposed face, and slips behind the
  // opposite shoulder. Follow the carrier's bend at every station.
  if (runner) {
    const host = vines[runner.host];
    const { start, end } = runner;
    const points: Knot[] = [];
    for (const node of host.points) {
      if (node.p.y < start || node.p.y > end) continue;
      const t = (node.p.y - start) / (end - start);
      const turn = MathUtils.degToRad(
        -104 +
          202 * MathUtils.smootherstep(t, 0.04, 0.8) -
          27 * MathUtils.smoothstep(t, 0.8, 1),
      );
      const exposure =
        MathUtils.smoothstep(t, 0, 0.18) *
        (1 - MathUtils.smoothstep(t, 0.85, 1));
      const reach = (node.radius + 0.026) * exposure;
      const p = node.p.clone();
      p.x += reach * Math.cos(node.bearing + turn);
      p.z += reach * Math.sin(node.bearing + turn);
      points.push({
        p,
        radius: 0.078 * (1 - 0.71 * t),
        bearing: node.bearing,
        key: node.key,
        color: [1.12, 1.05, 0.96],
      });
    }
    points[points.length - 1].key = true;
    vines.push({ points, primary: false });
  }
  growth.set(source, vines);
  return vines;
}

// The core and bank dressing use the same fitted shoots as the rendered wood.
export function climbersAt(vines: Vine[], y: number) {
  return vines.flatMap((v) => {
    const knot = atHeight(v, y);
    return knot ? [knot] : [];
  });
}
