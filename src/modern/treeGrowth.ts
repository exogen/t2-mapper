import type { DTSMeshData, DTSShapeData } from "../dts/dtsTypes";
export type Trail = {
  radius: number;
  parent?: number;
  // Height in trunk-node space and bearing in degrees around its spine.
  // A shoot's bearings are relative to its parent's heading at the fork.
  bends: [height: number, bearing: number][];
};

export interface TreeGrowth {
  object: string;
  twinStems: boolean;
  trails: Trail[];
  runner?: { host: number; start: number; end: number };
}
const trunks = new WeakMap<DTSMeshData, TreeGrowth>();
export function treeGrowth(source: DTSMeshData) {
  return trunks.get(source);
}
export function setTreeGrowth(data: DTSShapeData, growth: TreeGrowth) {
  if (typeof growth.twinStems !== "boolean" || !Array.isArray(growth.trails))
    throw new Error("Tree growth requires twinStems and trails");
  const { trails, runner } = growth;
  const contains = (trail: Trail, start: number, end: number) =>
    start >= trail.bends[0][0] && end <= trail.bends.at(-1)![0];
  for (const [i, trail] of trails.entries()) {
    if (
      !trail ||
      !Number.isFinite(trail.radius) ||
      trail.radius <= 0 ||
      !Array.isArray(trail.bends) ||
      trail.bends.length < 2 ||
      !trail.bends.every(
        (bend, j, bends) =>
          Array.isArray(bend) &&
          bend.length === 2 &&
          bend.every(Number.isFinite) &&
          (j === 0 || bend[0] > bends[j - 1][0]),
      )
    )
      throw new Error("Invalid vine trail " + i);
    if (trail.parent !== undefined) {
      const start = trail.bends[0][0];
      if (
        !Number.isInteger(trail.parent) ||
        trail.parent < 0 ||
        trail.parent >= i ||
        !contains(
          trails[trail.parent],
          start,
          Math.min(start + 0.65, trail.bends.at(-1)![0]),
        )
      )
        throw new Error("Invalid vine fork on trail " + i);
    }
  }
  if (
    runner &&
    (!Number.isInteger(runner.host) ||
      !trails[runner.host] ||
      !(runner.start < runner.end) ||
      !contains(trails[runner.host], runner.start, runner.end))
  )
    throw new Error("Invalid vine runner");
  const trunk = data.objects.find(
    (o) => data.names[o.nameIndex] === growth.object,
  );
  if (!trunk) throw new Error(`Missing authored trunk object ${growth.object}`);
  trunks.set(data.meshes[trunk.startMeshIndex], growth);
}
