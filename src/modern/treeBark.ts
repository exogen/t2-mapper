import { MathUtils, Vector2, Vector3, type Matrix4 } from "three";
import { terrainHeightAt, terrainHoleAt } from "../collision/terrainCollision";
import { dtsTriangles, dtsVector } from "../dts/dtsGeometry";
import type { DTSMeshData } from "../dts/dtsTypes";
import { climbersAt, treeClimbers } from "./treeClimbers";
import { buffers, geometry, oldwoodTileSize } from "./treeGeometry";
import { treeGrowth } from "./treeGrowth";

const tau = 2 * Math.PI;
const buttressAngles = [0.02, 0.84, 1.73, 2.48, 3.47, 4.23, 5.18, 5.71];
const mix = (a: number, b: number, t: number) => a + (b - a) * t;

export const hasTwinStems = (source: DTSMeshData) =>
  !!treeGrowth(source)?.twinStems;
export const cleftAngle = 0.52;
const heelHeight = -0.48,
  arch = 3.68;

// Position and reach along the shaft (fractions of its height), bearing and
// offset in local radii. Long shoulders alternate with shorter hollows on
// different faces. The same stations guide where the mesh needs an extra ring.
// prettier-ignore
const growthBends = [
  // crest, below, above, bearing, offset
  [0.114, 0.065, 0.091,  2.20,  0.053],
  [0.229, 0.078, 0.055, -0.70, -0.032],
  [0.348, 0.088, 0.125,  0.97,  0.086],
  [0.497, 0.071, 0.099, -2.52,  0.098],
  [0.607, 0.097, 0.061,  0.27, -0.048],
  [0.718, 0.052, 0.109,  2.68,  0.113],
  [0.859, 0.089, 0.055, -1.49,  0.104],
  [0.939, 0.043, 0.054,  0.83, -0.068],
] as const;

// Horizontal supports of the painted DTS trunk. A convex section preserves its
// silhouette from every azimuth, including at an open branch socket. Keep the
// native tilt, asymmetry and bend through the first fork.
export function trunkProfile(source: DTSMeshData) {
  const cached = profiles.get(source);
  if (cached) return cached;
  const vertices = Array.from({ length: source.vertices.length / 3 }, (_, i) =>
    dtsVector(source.vertices, i * 3),
  );
  const faces = source.primitives.flatMap((p) =>
    Array.from(dtsTriangles(source, p)),
  );
  const H = source.bounds.max[2];
  const sections = new Map<number, TrunkSlice>();
  const profile = (height: number) => {
    const y = MathUtils.clamp(Math.round(height * 256) / 256, 0.002, H - 0.002);
    let slice = sections.get(y);
    if (!slice) {
      const cuts: Vector2[] = [];
      for (let i = 0; i < faces.length; i += 3)
        for (let j = 0; j < 3; j++) {
          const a = vertices[faces[i + j]],
            b = vertices[faces[i + ((j + 1) % 3)]];
          if (a.y > y === b.y > y) continue;
          const f = (y - a.y) / (b.y - a.y);
          cuts.push(new Vector2(mix(a.x, b.x, f), mix(a.z, b.z, f)));
        }
      slice = trunkSlice(cuts);
      sections.set(y, slice);
    }
    return slice;
  };
  profiles.set(source, profile);
  return profile;
}

function trunkSlice(cuts: Vector2[]) {
  cuts.sort((a, b) => a.x - b.x || a.y - b.y);
  function chain(points: Vector2[]) {
    const edge: Vector2[] = [];
    for (const c of points) {
      while (edge.length >= 2) {
        const a = edge[edge.length - 2],
          b = edge[edge.length - 1];
        if ((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x) > 1e-12)
          break;
        edge.pop();
      }
      edge.push(c);
    }
    edge.pop();
    return edge;
  }
  const lower = chain(cuts),
    hull = lower.concat(chain(cuts.reverse()));
  let x = 0,
    z = 0,
    area = 0;
  const planes = hull.map((a, i) => {
    const b = hull[(i + 1) % hull.length],
      cross = a.cross(b);
    area += cross;
    x += (a.x + b.x) * cross;
    z += (a.y + b.y) * cross;
    const length = a.distanceTo(b);
    const nx = (b.y - a.y) / length,
      nz = (a.x - b.x) / length;
    return { nx, nz, support: nx * a.x + nz * a.y };
  });
  return {
    x: x / (3 * area),
    z: z / (3 * area),
    radius(cx: number, cz: number, dx: number, dz: number, inset = 0) {
      let r = Infinity;
      for (const p of planes) {
        const facing = p.nx * dx + p.nz * dz;
        if (facing > 1e-12)
          r = Math.min(r, (p.support - inset - p.nx * cx - p.nz * cz) / facing);
      }
      return r;
    },
  };
}
type TrunkSlice = ReturnType<typeof trunkSlice>;
const profiles = new WeakMap<DTSMeshData, (y: number) => TrunkSlice>();

export function trunkClimbers(source: DTSMeshData) {
  return treeClimbers(source, trunkProfile(source));
}

// Allow planted roots a shallow lip outside the stock wood.
function seatGroundRoot(ring: TrunkSlice, p: Vector3, lip: number) {
  const dx = p.x - ring.x,
    dz = p.z - ring.z;
  const t = ring.radius(ring.x, ring.z, dx, dz, -lip);
  if (t >= 1 - 1e-7) return false;
  p.x = ring.x + dx * Math.max(0, t);
  p.z = ring.z + dz * Math.max(0, t);
  return true;
}

type BarkSection = (
  angle: number,
  height: number,
  lip?: number,
) => { p: Vector3; rib: number; shelter: number; stem: number; crease: number };
const surfaces = new WeakMap<DTSMeshData, BarkSection>();

// Two uneven stems press together as they grow. The opening follows the
// lateral drift of their inner faces. Above it only the outside groove and
// shoulders survive, gradually winding into the continuous upper trunk.
function stemUnion(
  y: number,
  height: number,
  handed: number,
  ring: TrunkSlice,
) {
  const h = y / height;
  const fused = MathUtils.smoothstep(y, arch, 7.2);
  const trace = 1 - MathUtils.smoothstep(h, 0.6, 0.88);
  const turn =
    handed *
    (0.93 * MathUtils.smoothstep(y, 3.8, height * 0.52) -
      0.43 * MathUtils.smoothstep(h, 0.53, 0.84));
  const x = Math.cos(cleftAngle + turn),
    z = Math.sin(cleftAngle + turn);
  const t = MathUtils.clamp((y - heelHeight) / (arch - heelHeight), 0, 1);
  const radius = ring.radius(ring.x, ring.z, -z, x);
  // The small foot lands outboard and leans into the weight-bearing stem.
  // Measure the lean within the native taper so the feet follow its slope.
  const footOffset =
    radius *
    (0.48 -
      0.2 * MathUtils.smoothstep(t, 0.26, 1) +
      handed * 0.024 * Math.sin(1.3 * Math.PI * t)) *
    trace;
  const center = mix(
    footOffset,
    0.16 * Math.sin(0.51 * y + (handed > 0 ? 0.63 : -0.32)) * trace,
    fused,
  );
  // Daylight opens all the way to the soil. The smaller heel flares at its
  // toe and rolls over the opening, leaving a short shadow under the elbow.
  const gap =
    (0.15 + 0.023 * Math.sin(1.5 * Math.PI * t + 0.4 * handed)) *
    Math.sqrt(Math.max(0, 1 - t * t));
  return {
    x,
    z,
    center,
    gap,
    trace,
    fused,
    depth: mix(1, (0.35 + 0.035 * Math.cos(0.72 * y)) * trace, fused),
  };
}

export function trunkSurface(source: DTSMeshData): BarkSection {
  const cached = surfaces.get(source);
  if (cached) return cached;
  const profile = trunkProfile(source);
  const twin = hasTwinStems(source);
  const grainPhase = twin ? (source.bounds.max[2] < 23 ? 0.63 : -0.32) : 0.12;
  const vines = trunkClimbers(source);
  // All vertices in a ring, including the finite differences for its normals,
  // share the same structural profile.
  const carves = new Map<number, ReturnType<typeof climbersAt>>();
  const joins = new Map<number, ReturnType<typeof stemUnion>>();
  const H = source.bounds.max[2];
  const bends = growthBends.map(([crest, below, above, bearing, offset]) => ({
    crest,
    below,
    above,
    offset,
    x: Math.cos(bearing + grainPhase * 3.2),
    z: Math.sin(bearing + grainPhase * 3.2),
  }));
  const bendsAt = new Map<number, { x: number; z: number; offset: number }[]>();
  const section: BarkSection = (angle, y, lip) => {
    const ring = profile(y),
      height = Math.max(0, y);
    let cx = ring.x,
      cz = ring.z;
    let rib = 0;
    for (let k = 0; k < buttressAngles.length; k++) {
      const twist =
        grainPhase + 0.34 * Math.sin(height * 0.39 + k * 1.7) + 0.055 * height;
      const peak = Math.max(0, Math.cos(angle - buttressAngles[k] - twist));
      rib = Math.max(
        rib,
        Math.pow(peak, 18 + 18 * Math.exp(-height / 2)) *
          (0.74 + 0.26 * Math.sin(2.1 * k + 0.8)),
      );
    }
    // Reserve shallow furrows within the stock section. The outer shoulders
    // carry its projected width while the sheltered side can retain a deep seam.
    const heel = 1 + 0.55 * MathUtils.clamp(y, -0.65, 0);
    const flare = Math.exp(-(((height - 2.6) / 2.8) ** 2));
    const relief =
      1 -
      (1 - rib) * (0.014 + 0.047 * Math.exp(-height / 3)) +
      (0.073 * rib - 0.018) * flare * MathUtils.smoothstep(y, 1.1, 2.2);
    let dx = Math.cos(angle),
      dz = Math.sin(angle);
    let offsetX = 0,
      offsetZ = 0,
      stem = 0,
      crease = 0;
    if (twin) {
      let join = joins.get(y);
      if (!join) {
        join = stemUnion(y, H, H < 23 ? 1 : -1, ring);
        joins.set(y, join);
      }
      const a = angle - cleftAngle,
        s = Math.sin(a),
        c = Math.cos(a),
        q = Math.abs(s);
      const side = lip ?? Math.sign(s);
      cx -= join.z * join.center;
      cz += join.x * join.center;
      // Each foot has its own rounded section. The light foot rolls away
      // sooner in depth, so its inner wall reads as the back of a root.
      const roll = side > 0 ? 0.5 : 0.23;
      const oval =
        (q * Math.sqrt(1 + roll * roll)) / Math.sqrt(q * q + roll * roll);
      const creaseWidth =
        0.26 + side * (0.042 + 0.036 * Math.sin(0.78 * y + grainPhase));
      const upperGroove = Math.max(0, 1 - q / creaseWidth) ** 4.2;
      const hollow = join.depth * mix(1 - oval, upperGroove, join.fused);
      const furrow =
        (1 - MathUtils.smoothstep(q, 0, 0.78)) * (1 - Math.min(1, 1.34 * q));
      const across = s * (1 - join.depth * mix(1 - q, furrow, join.fused));
      const depth =
        Math.sign(c) * Math.sqrt(1 - across * across) * (1 - hollow);
      dx = depth * join.x - across * join.z;
      dz = depth * join.z + across * join.x;
      // Keep the outward cheeks against the original footprint while
      // the inward faces of the feet roll away into the opening.
      const support = MathUtils.smoothstep(q, 0.16, 0.53) * (1 - join.fused);
      const reach = mix(1, 1 / Math.max(0.01, Math.hypot(dx, dz)), support);
      dx *= reach;
      dz *= reach;
      const lipOffset = side * join.gap * (1 - q);
      offsetX = -join.z * lipOffset;
      offsetZ = join.x * lipOffset;
      stem = join.trace * side * MathUtils.smoothstep(q, 0, 0.48);
      crease = hollow * join.trace;
    }
    const length = Math.hypot(dx, dz);
    const key = Math.round(height * 256);
    let cuts = carves.get(key);
    if (!cuts) {
      cuts = climbersAt(vines, key / 256);
      carves.set(key, cuts);
    }
    const radial =
      length > 1e-8 ? ring.radius(cx, cz, dx / length, dz / length) : 0;
    let cut = 0,
      shelter = 0;
    for (const stem of cuts) {
      if (length < 1e-8 || radial <= 0) continue;
      const x = stem.p.x - cx,
        z = stem.p.z - cz;
      const along = (x * dx + z * dz) / length,
        across = (x * dz - z * dx) / length;
      if (along <= 0) continue;
      // Leave a rolled shoulder along either side of a vine. Its round
      // back can lift clear of the wood in a bend and settle again higher up.
      const width = Math.abs(across) / stem.radius;
      const weight = 1 - MathUtils.smoothstep(width, 0.22, 2.1);
      const depth = MathUtils.clamp(
        (radial - along + 0.68 * stem.radius) / radial,
        0,
        0.34,
      );
      const disc = 1 - width * width;
      const coverage =
        MathUtils.smoothstep(
          (along + stem.radius * Math.sqrt(Math.max(0, disc))) / radial,
          0.9,
          0.98,
        ) * MathUtils.smoothstep(disc, -0.1, 0.6);
      cut = Math.max(cut, weight * Math.min(depth, 0.032 + 0.28 * coverage));
      shelter = Math.max(
        shelter,
        (1 - MathUtils.smoothstep(width, 0.65, 3.3)) *
          MathUtils.smoothstep(stem.radius, 0.025, 0.16),
      );
    }
    let r = 0;
    if (length > 1e-8) {
      const nx = dx / length,
        nz = dz / length;
      // Average neighboring surface positions to soften the stock polygon's
      // corners. Project back onto this ray and keep the planted rim inside.
      const c = Math.cos(0.15),
        s = Math.sin(0.15);
      const around =
        0.5 *
        c *
        (ring.radius(cx, cz, nx * c - nz * s, nz * c + nx * s) +
          ring.radius(cx, cz, nx * c + nz * s, nz * c - nx * s));
      let active = bendsAt.get(key);
      if (!active) {
        active = [];
        const h = key / (256 * H);
        for (const bend of bends) {
          const dist =
            (h - bend.crest) / (h < bend.crest ? bend.below : bend.above);
          if (Math.abs(dist) < 1)
            active.push({
              x: bend.x,
              z: bend.z,
              offset:
                bend.offset * (1 - MathUtils.smoothstep(Math.abs(dist), 0, 1)),
            });
        }
        bendsAt.set(key, active);
      }
      let shoulder = 0;
      for (const bend of active) {
        const facing = nx * bend.x + nz * bend.z;
        shoulder +=
          bend.offset * (0.2 * facing + 0.8 * Math.max(0, facing) ** 2);
      }
      r =
        Math.min(radial, Math.max(radial * 0.977, mix(radial, around, 0.76))) *
        (relief + shoulder * (1 - 0.76 * shelter) * (1 - crease)) *
        heel *
        (1 - cut);
    }
    const p = new Vector3(cx + dx * r + offsetX, y, cz + dz * r + offsetZ);
    if (twin && y < 1.7)
      seatGroundRoot(ring, p, 0.08 * MathUtils.smoothstep(y, 1, 1.7));
    return { p, rib, shelter, stem, crease };
  };
  const rounded: BarkSection = (angle, y, lip) => {
    const sample = section(angle, y, lip);
    // Ease the abrupt changes of axis at the native fork rings. Endpoints
    // and the small opening at the foot keep their own authored sections.
    const h = Math.min(
      0.64,
      (y - 1.7) * 0.42,
      Math.abs(y - arch) * 0.55,
      (H - y) * 0.45,
    );
    if (h > 0.02) {
      const eased = section(angle, y - h, lip)
        .p.add(section(angle, y + h, lip).p)
        .multiplyScalar(0.5)
        .sub(sample.p);
      const ring = profile(y);
      const radius = Math.hypot(sample.p.x - ring.x, sample.p.z - ring.z);
      sample.p.add(eased.multiplyScalar(0.68).clampLength(0, 0.026 * radius));
    }
    return sample;
  };
  surfaces.set(source, rounded);
  return rounded;
}

// Ground cover grows around the union of the core and the outlying stems.
// Use the same circular sections as the rendered mesh at the planting site.
export function trunkFootprint(source: DTSMeshData) {
  const core = trunkSurface(source),
    profile = trunkProfile(source);
  const vines = trunkClimbers(source);
  return (angle: number, y: number) => {
    let p = core(angle, y).p;
    const ring = profile(y),
      x = Math.cos(angle),
      z = Math.sin(angle);
    for (const stem of climbersAt(vines, y)) {
      const dx = stem.p.x - ring.x,
        dz = stem.p.z - ring.z;
      const along = dx * x + dz * z,
        across = dx * z - dz * x;
      const disc = stem.radius ** 2 - across ** 2;
      if (disc < 0 || along <= 0) continue;
      const extent = along + Math.sqrt(disc);
      const outside = new Vector3(ring.x + x * extent, y, ring.z + z * extent);
      if ((outside.x - p.x) * x + (outside.z - p.z) * z > 0) p = outside;
    }
    return p;
  };
}

// A point in the air between the stems. Depth runs from the back of the
// trunk (-1) to the front (+1). Planting rays start here and find the inner
// bark of the actual LOD, including any vine passing across the opening.
export function trunkCleft(source: DTSMeshData) {
  if (!hasTwinStems(source)) return;
  const profile = trunkProfile(source);
  const H = source.bounds.max[2];
  return (t: number, depth: number) => {
    const y = mix(heelHeight, arch, t),
      ring = profile(y);
    const { x, z, center } = stemUnion(y, H, H < 23 ? 1 : -1, ring);
    const across = new Vector3(-z, 0, x);
    const p = new Vector3(ring.x, y, ring.z);
    p.addScaledVector(across, center);
    const along = new Vector3(x, 0, z).multiplyScalar(depth < 0 ? -1 : 1);
    const extent = ring.radius(p.x, p.z, along.x, along.z);
    return { p: p.addScaledVector(along, Math.abs(depth) * extent), across };
  };
}

export function trunkRows(source: DTSMeshData, twin: boolean) {
  const H = source.bounds.max[2];
  const rows = [
    heelHeight,
    0,
    0.14,
    0.38,
    0.76,
    1.3,
    ...(twin ? [1.7, 2.18, 2.38, 2.61] : []),
    1.95,
    2.8,
    ...(twin ? [3.05, 3.38, arch - 0.12, arch - 0.04, arch] : []),
    3.9,
    ...(twin ? [4.13, 4.55] : []),
    5.2,
    6.8,
    8.8,
    H * 0.93,
    H - 0.38,
    H,
  ];
  // Follow the stock changes of taper and the elbows at branch junctions.
  for (let i = 2; i < source.vertices.length; i += 3) {
    const y = source.vertices[i];
    if (rows.every((h) => Math.abs(h - y) > 0.13)) rows.push(y);
  }
  // Keep the host surface under the elongated lower branch collar.
  for (const y of [H * 0.265 - 0.52, H * 0.265, H * 0.265 + 0.52])
    if (rows.every((h) => Math.abs(h - y) > 0.24)) rows.push(y);
  // Give a bend a crest and space to roll back onto the shaft. A native
  // fork or a ring already supporting the cleft can do the same job.
  for (const [crest, below, above] of growthBends)
    for (const h of [crest, crest - 0.68 * below, crest + 0.7 * above]) {
      const y = H * h;
      if (rows.every((other) => Math.abs(other - y) > 0.35)) rows.push(y);
    }
  return rows.sort((a, b) => a - b);
}

// All LODs and planted buttresses use this same unwrap. Distribute texels by
// physical arc length around each stem, including the back surface of the cleft.
type BarkUV = (angle: number, y: number) => [number, number];
const barkCharts = new WeakMap<DTSMeshData, BarkUV>();
export function trunkBarkUV(source: DTSMeshData): BarkUV {
  const cached = barkCharts.get(source);
  if (cached) return cached;
  const split = hasTwinStems(source);
  const startAngle = split ? cleftAngle : 0;
  const repeats = split ? 4 : 3;
  const at = trunkSurface(source),
    rows = trunkRows(source, split);
  const steps = 44;
  let previous: Vector3[] | undefined,
    previousPitch = 0,
    v = 0;
  const chart = rows.map((y) => {
    const points: Vector3[] = [],
      u: number[] = [];
    // Two returning charts can share both edges with any physical tile size.
    // Center each chart on the grain so tapering the stem introduces little shear.
    let circumference = 0;
    for (let half = 0; half < 2; half++) {
      const start = points.length;
      let arc = 0;
      for (let i = 0; i <= steps; i++) {
        const angle = startAngle + Math.PI * (half + i / steps);
        const p = at(angle, y, half === 0 ? 1 : -1).p;
        if (i) arc += p.distanceTo(points[points.length - 1]);
        points.push(p);
        u.push(arc);
      }
      circumference += arc;
      for (let i = start; i < u.length; i++)
        u[i] = (half ? -1 : 1) * (u[i] / arc - 0.5);
    }
    const pitch = oldwoodTileSize(circumference / repeats);
    for (let i = 0; i < u.length; i++)
      u[i] = 1 + (circumference / (2 * pitch)) * u[i];
    const prior = previous;
    if (prior)
      v -=
        points.reduce((sum, p, i) => sum + p.distanceTo(prior[i]), 0) /
        points.length /
        ((pitch + previousPitch) * 0.5);
    previous = points;
    previousPitch = pitch;
    // The subordinate stem has its own grain running past the first one's.
    // Ease the phase back into the common bark where their growth merges.
    const secondV = split
      ? v +
        (0.36 + 0.055 * Math.sin(0.42 * y)) *
          (1 - MathUtils.smoothstep(y / source.bounds.max[2], 0.59, 0.86))
      : v;
    return { u, v, secondV };
  });
  const uv: BarkUV = (angle, y) => {
    const turn = (angle - startAngle) / tau;
    const column = (turn - Math.floor(turn)) * 2 * steps;
    const i = Math.min(2 * steps - 1, Math.floor(column)),
      k = i + Math.floor(i / steps);
    const atRow = (j: number) =>
      mix(chart[j].u[k], chart[j].u[k + 1], column - i);
    const upper = rows.findIndex((h) => h >= y);
    const j = upper < 0 ? rows.length - 2 : Math.max(0, upper - 1);
    const t = (y - rows[j]) / (rows[j + 1] - rows[j]);
    const grain = i >= steps ? "secondV" : "v";
    return [
      mix(atRow(j), atRow(j + 1), t),
      mix(chart[j][grain], chart[j + 1][grain], t),
    ];
  };
  barkCharts.set(source, uv);
  return uv;
}
// Carry each stem's pigment into its planted toes. Their shared bark painting
// supplies the grain. Damp hollows retain a little moss and contact shade.
export function writeBarkColor(
  colors: number[],
  y: number,
  rib: number,
  stem: number,
  crease: number,
  moss: number,
) {
  const shade =
    (1 - 0.085 * (1 - rib) * Math.exp(-Math.max(0, y) / 4)) *
    (1 - 0.22 * crease);
  colors.push(
    shade * (1 - 0.13 * moss) * (1 + 0.093 * stem),
    shade * (1 + 0.3 * moss) * (1 + 0.155 * stem),
    shade * (1 - 0.3 * moss) * (1 + 0.182 * stem),
  );
}

// Short buttress toes join the live bark section to the actual bank. Sample
// the terrain under both margins of each toe so even its downhill edge seats.
export function buildGroundRoots(
  source: DTSMeshData,
  world: Matrix4,
  rim: Vector3[],
) {
  const section = trunkSurface(source),
    uvAt = trunkBarkUV(source),
    profile = trunkProfile(source);
  const out = buffers(),
    inverse = world.clone().invert();
  const level = new Vector3(),
    axis = new Vector3(),
    tangent = new Vector3(),
    localAxis = new Vector3();
  const scale = new Vector3().setFromMatrixScale(world);
  const lip = 0.16 / Math.max(scale.x, scale.z);
  const across = 6,
    rows = 10;
  for (const index of [0, 3, 7, 10, 13]) {
    const angle = (tau * index) / rim.length;
    const seat = rim[index].clone();
    const height = terrainHeightAt(seat.z, seat.x);
    if (height === null || terrainHoleAt(seat.z, seat.x)) continue;
    seat.y = height;
    const y = level.copy(seat).applyMatrix4(inverse).y;
    // A structural stem already occupies these toes and is rooted on its
    // own. Only extend the buttresses that actually meet the main trunk.
    const base = section(angle, y).p;
    if (
      Math.hypot(base.x - level.x, base.z - level.z) *
        Math.max(scale.x, scale.z) >
      0.24
    )
      continue;
    const ring = profile(y);
    axis.set(level.x - ring.x, 0, level.z - ring.z).transformDirection(world);
    axis.y = 0;
    axis.normalize();
    tangent.set(-axis.z, 0, axis.x);
    // Measure from the exposed bank to the reference outline at that height.
    // The wider, buried rim can be several metres away on a steep bank.
    localAxis.copy(seat).add(axis).applyMatrix4(inverse).sub(level);
    const reach = Math.min(
      1.12,
      ring.radius(level.x, level.z, localAxis.x, localAxis.z, -lip),
    );
    if (reach < 0.07) continue;
    const width = Math.min(0.55, 0.15 + 0.4 * reach);
    const start = out.position.length / 3;
    let supported = true;
    for (let j = 0; j <= rows; j++) {
      const t = j / rows,
        trail = Math.max(0, (t - 0.5) * 2),
        rise = Math.max(0, 1 - 2 * t);
      const localY = y + (rise * (1.38 + 0.33 * Math.sin(index))) / scale.y;
      const phi = angle + 0.1 * rise * rise * Math.sin(1.3 + index);
      const mid = section(phi, localY).p;
      const radius = Math.max(
        0.1,
        Math.hypot(mid.x, mid.z) * Math.min(scale.x, scale.z),
      );
      const breadth = width * (0.08 + 0.92 * Math.sin(Math.PI * t) ** 0.67);
      for (let i = 0; i <= across; i++) {
        const side = (2 * i) / across - 1;
        const az = phi + (side * breadth) / radius;
        const { p, rib, stem, crease } = section(az, localY);
        p.applyMatrix4(world);
        const crest = (1 - side * side) * Math.sin(t * Math.PI) ** 0.8;
        const relief = width * (0.78 * crest - 0.085);
        p.addScaledVector(axis, relief * (1 - trail) + reach * trail);
        p.addScaledVector(
          tangent,
          Math.sin(trail * Math.PI) * 0.12 * reach * Math.sin(index + 1),
        );
        // The bank sets the actual height. If the narrower section there pulls
        // the toe inward, seat it again on the terrain under its new position.
        for (let pass = 0; ; pass++) {
          const h = terrainHeightAt(p.z, p.x);
          if (h === null || terrainHoleAt(p.z, p.x)) supported = false;
          if (j >= rows / 2)
            p.y = (h ?? height) + relief * (0.7 + 0.3 * trail) - 0.055 * trail;
          else if (j === rows / 2 - 1)
            p.y = Math.max(p.y, (h ?? height) + relief * 0.4);
          p.applyMatrix4(inverse);
          if (!seatGroundRoot(profile(p.y), p, lip) || pass === 2) break;
          p.applyMatrix4(world);
        }
        out.position.push(p.x, p.y, p.z);
        const [u, v] = uvAt(az, localY);
        out.uv.push(u, v + (trail * reach) / (4.4 * scale.y));
        writeBarkColor(out.color, localY, rib, stem, crease, 0);
      }
    }
    if (!supported) continue;
    for (let j = 0; j < rows; j++)
      for (let i = 0; i < across; i++) {
        const a = start + j * (across + 1) + i,
          b = a + across + 1;
        out.indices.push(a, a + 1, b, b, a + 1, b + 1);
      }
  }
  if (!out.indices.length) return;
  const g = geometry(out);
  // Let Three accumulate the face normals in a full-precision buffer.
  g.computeVertexNormals();
  return g;
}
