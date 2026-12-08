import {
  Color,
  MathUtils,
  Matrix3,
  Matrix4,
  SRGBColorSpace,
  Vector3,
  type Texture,
} from "three";
import { DIFSurfaceFlags } from "../dif/dif";
import type { DIFModel } from "../dif/difLoader";
import { torqueVecToThree } from "../scene/coordinates";
import { texturePixels, type TexturePixels } from "../texturePixels";
import { interiorFixtureMask } from "./interiorFixtureMask";

export interface InteriorTerrainEmitter {
  center: Vector3;
  normal: Vector3;
  axis: Vector3;
  halfLength: number;
  radius: number;
  radiance: Color;
}

/** Sample a DIF image with the same texel centers and row orientation as WebGL. */
export function sampleTerrainLightTexture(
  { data, width, height }: TexturePixels,
  u: number,
  v: number,
  out: Color,
  repeat = false,
): void {
  const x = u * width - 0.5;
  const y = v * height - 0.5;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const tx = x - x0;
  const ty = y - y0;
  const address = (i: number, n: number) =>
    repeat ? MathUtils.euclideanModulo(i, n) : MathUtils.clamp(i, 0, n - 1);
  const xa = address(x0, width);
  const xb = address(x0 + 1, width);
  const ya = address(y0, height);
  const yb = address(y0 + 1, height);
  const a = (ya * width + xa) * 4;
  const b = (ya * width + xb) * 4;
  const c = (yb * width + xa) * 4;
  const d = (yb * width + xb) * 4;
  const sample = (channel: number) =>
    MathUtils.lerp(
      MathUtils.lerp(data[a + channel], data[b + channel], tx),
      MathUtils.lerp(data[c + channel], data[d + channel], tx),
      ty,
    ) / 255;
  out.setRGB(sample(0), sample(1), sample(2));
}

const component = ([x, y, z, w]: readonly number[], point: Vector3): number =>
  point.z * x + point.x * y + point.y * z + w;

/** Approximate visible luminaires as emitting line or compact area sources.
 * The DIF contains baked color on receiving faces, not the original editors'
 * point lights. Albedo and lightmap samples separate the bright lens from
 * the non-emitting regions on the same material (such as post caps). */
export function collectInteriorTerrainEmitters(
  model: DIFModel,
  matrix: Matrix4,
  albedoByPath: ReadonlyMap<string, Texture>,
  alarm: boolean,
  fixtures: ReadonlySet<string>,
): InteriorTerrainEmitter[] {
  const { interior, lightMaps } = model;
  const atlasIndices =
    alarm && interior.hasAlarmState
      ? interior.alarmLightMapIndices
      : interior.normalLightMapIndices;
  const normalMatrix = new Matrix3().getNormalMatrix(matrix);
  const sample = new Vector3();
  const localSample = new Vector3();
  const baseColor = new Color();
  const bakedColor = new Color();
  const edge = new Vector3();
  const result: InteriorTerrainEmitter[] = [];

  for (const [index, surface] of interior.surfaces.entries()) {
    if (!(surface.flags & DIFSurfaceFlags.OutsideVisible)) continue;
    const path = interior.materialNames[surface.textureIndex];
    if (!fixtures.has(path)) continue;
    const albedo = albedoByPath.get(path);
    const atlas = lightMaps[atlasIndices[index]];
    if (!albedo || !atlas) continue;
    const paint = texturePixels(albedo);
    const lighting = texturePixels(atlas);
    if (!paint || !lighting) continue;

    const plane = interior.planes[surface.planeIndex & 0x7fff];
    const normal = new Vector3();
    torqueVecToThree(interior.normals[plane.normalIndex], normal);
    if (surface.planeIndex & 0x8000) normal.negate();
    normal.applyNormalMatrix(normalMatrix);

    const local = Array.from({ length: surface.windingCount }, (_, i) =>
      torqueVecToThree(
        interior.points[interior.windings[surface.windingStart + i]],
        new Vector3(),
      ),
    );
    const points = local.map((p) => p.clone().applyMatrix4(matrix));
    // Unfold the strip into its boundary so a diagonal does not skew the
    // direction of an otherwise horizontal rail or post light.
    const order = [0];
    for (let i = 1; i < points.length; i += 2) order.push(i);
    for (let i = (points.length - 1) & ~1; i > 0; i -= 2) order.push(i);
    const axis = new Vector3();
    for (let i = 0; i < order.length; i++) {
      edge.subVectors(points[order[(i + 1) % order.length]], points[order[i]]);
      if (edge.lengthSq() > axis.lengthSq()) axis.copy(edge);
    }
    if (axis.lengthSq() < 1e-8) continue;
    axis.normalize();

    const [s, t] = interior.texGen[surface.texGenIndex];
    const [ls, lt] = surface.lightMapTexGen;
    const center = new Vector3();
    const radiance = new Color(0, 0, 0);
    let totalArea = 0;
    let emittedArea = 0;
    for (let i = 2; i < points.length; i++) {
      const a = points[i - 2];
      const b = points[i - 1];
      const c = points[i];
      const area =
        0.5 * edge.subVectors(b, a).cross(sample.subVectors(c, a)).length();
      if (area < 1e-8) continue;
      totalArea += area;
      const samples = 30;
      for (let j = 0; j < samples; j++) {
        // Equal-area low-discrepancy samples across the triangle. The skewed
        // coordinates avoid repeatedly hitting the same texel on long strips.
        const root = Math.sqrt((j + 0.5) / samples);
        const across = (j * 0.61803398875) % 1;
        const wa = 1 - root;
        const wb = root * (1 - across);
        const wc = root * across;
        localSample
          .copy(local[i - 2])
          .multiplyScalar(wa)
          .addScaledVector(local[i - 1], wb)
          .addScaledVector(local[i], wc);
        sample
          .copy(a)
          .multiplyScalar(wa)
          .addScaledVector(b, wb)
          .addScaledVector(c, wc);
        sampleTerrainLightTexture(
          paint,
          component(s, localSample),
          component(t, localSample),
          baseColor,
          true,
        );
        const { r, g, b: blue } = baseColor;
        const coverage = interiorFixtureMask(baseColor);
        if (coverage === 0) continue;
        sampleTerrainLightTexture(
          lighting,
          component(ls, localSample),
          component(lt, localSample),
          bakedColor,
        );
        const baked = MathUtils.smoothstep(
          Math.max(bakedColor.r, bakedColor.g, bakedColor.b),
          0.13,
          0.83,
        );
        const weight = (area / samples) * coverage * baked;
        if (!weight) continue;
        center.addScaledVector(sample, weight);
        emittedArea += weight;
        baseColor.setRGB(r, g, blue, SRGBColorSpace);
        radiance.r += baseColor.r * weight;
        radiance.g += baseColor.g * weight;
        radiance.b += baseColor.b * weight;
      }
    }
    if (emittedArea < 0.001 || emittedArea < totalArea * 0.018) continue;
    center.divideScalar(emittedArea);
    const projections = points.map((point) => point.dot(axis));
    const low = Math.min(...projections);
    const high = Math.max(...projections);
    const length = high - low;
    if (length < 1e-4) continue;
    const span = totalArea / length;
    const strip = length > span * 3;
    if (strip)
      center.addScaledVector(axis, (high + low) * 0.5 - center.dot(axis));
    center.addScaledVector(normal, 0.06);
    const radianceScale =
      (0.88 * MathUtils.smoothstep(emittedArea / length, 0, 0.28)) /
      emittedArea;
    radiance.multiplyScalar(radianceScale);
    result.push({
      center,
      normal,
      axis,
      halfLength: strip ? length * 0.5 : 0,
      radius: 6 + 6 * MathUtils.smoothstep(emittedArea / length, 0, 0.65),
      radiance,
    });
  }
  return result;
}
