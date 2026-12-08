import { MathUtils, type Color } from "three";

const maskStart = 0.62;
const maskEnd = 0.9;
const redLens = 0.62;

/** Estimate emissive coverage from the lens paint. The caller identifies the
 * material as a fixture first. Colors here are the original sRGB bytes. */
export function interiorFixtureMask({
  r,
  g,
  b,
}: Pick<Color, "r" | "g" | "b">): number {
  const core = Math.max(
    Math.min(r, g),
    Math.min(r, b),
    Math.min(g, b),
    r - Math.max(g, b) * redLens,
  );
  return MathUtils.smoothstep(core, maskStart, maskEnd);
}

export const glslInteriorFixtureMask = /* glsl */ `
float interiorFixtureMask(vec3 paint) {
  float core = max(max(min(paint.r, paint.g), min(paint.r, paint.b)),
                   max(min(paint.g, paint.b), paint.r - max(paint.g, paint.b) * ${redLens}));
  return smoothstep(${maskStart}, ${maskEnd}, core);
}`;

// An orange indicator often has one nearly white highlight and a much wider
// saturated orange lens. Its surrounding gray and brown housing stays shaded.
export function nativeLensMask(color: Pick<Color, "r" | "g" | "b">) {
  const { r, g, b } = color;
  const orange =
    MathUtils.smoothstep(r - 1.35 * g, 0.02, 0.22) *
    MathUtils.smoothstep(r - 1.8 * b, 0.12, 0.42) *
    MathUtils.smoothstep(r, 0.32, 0.72);
  return Math.max(interiorFixtureMask(color), orange);
}

export const glslNativeLensMask = /* glsl */ `
float nativeLensMask(vec3 c) {
  float orange=smoothstep(.02,.22,c.r-1.35*c.g)*smoothstep(.12,.42,c.r-1.8*c.b)*smoothstep(.32,.72,c.r);
  return max(interiorFixtureMask(c),orange);
}`;
