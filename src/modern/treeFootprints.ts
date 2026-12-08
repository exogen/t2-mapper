import type { Vector3 } from "three";

export interface TreeFoot {
  center: Vector3;
  radius: number;
  rim: Vector3[];
}
interface Forest {
  feet: Set<TreeFoot>;
  revision: number;
}
const forests = new WeakMap<object, Forest>();
export const treeFeet = (engine: object) => forests.get(engine);

export function ensureTreeFeet(engine: object) {
  let forest = forests.get(engine);
  if (!forest) forests.set(engine, (forest = { feet: new Set(), revision: 0 }));
  return forest;
}

// Distance to the outside of the fluted perimeter. Weeds grow in the
// sheltered pockets; the interior of the trunk cannot seed a second meadow.
export function rootShelter(feet: TreeFoot[], x: number, z: number) {
  let shelter = 0;
  for (const foot of feet) {
    const reach = Math.min(2.6, 0.85 + 0.3 * foot.radius);
    if (
      Math.abs(x - foot.center.x) > foot.radius + reach ||
      Math.abs(z - foot.center.z) > foot.radius + reach
    )
      continue;
    let inside = false,
      distance = Infinity;
    for (let i = 0, j = foot.rim.length - 1; i < foot.rim.length; j = i++) {
      const a = foot.rim[j],
        b = foot.rim[i],
        dx = b.x - a.x,
        dz = b.z - a.z;
      if (a.z > z !== b.z > z && x < a.x + (dx * (z - a.z)) / dz)
        inside = !inside;
      const t = Math.max(
        0,
        Math.min(
          1,
          ((x - a.x) * dx + (z - a.z) * dz) /
            Math.max(dx * dx + dz * dz, 0.00001),
        ),
      );
      distance = Math.min(
        distance,
        (x - a.x - t * dx) ** 2 + (z - a.z - t * dz) ** 2,
      );
    }
    if (!inside)
      shelter = Math.max(
        shelter,
        (1 - Math.min(1, Math.sqrt(distance) / reach)) ** 1.1,
      );
  }
  return shelter;
}
