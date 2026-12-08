import { getMaterialColor } from "../manifest";
import type { ParticleKey } from "./types";

type Colors = Pick<ParticleKey, "r" | "g" | "b" | "a">[];
const cache = new WeakMap<number[], Colors>();
export function terrainParticleColors(
  textureName: string | undefined,
  overrides?: ReadonlyMap<string, number[]>,
): Pick<ParticleKey, "r" | "g" | "b" | "a">[] | undefined {
  if (!textureName) return undefined;
  const name = textureName
    .replace(/\\/g, "/")
    .toLowerCase()
    .replace(/^terrain[./]/, "");
  const key = "terrain/" + name;
  const p = overrides?.get(key) ?? getMaterialColor(key);
  if (!p) return;
  const cached = cache.get(p);
  if (cached) return cached;
  const colors = [
    { r: p[0], g: p[1], b: p[2], a: p[3] },
    { r: p[0], g: p[1], b: p[2], a: p[4] },
    { r: 1, g: 1, b: 1, a: 0 },
    { r: 1, g: 1, b: 1, a: 0 },
  ];
  cache.set(p, colors);
  return colors;
}
