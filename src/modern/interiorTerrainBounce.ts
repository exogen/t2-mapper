import { Color, Matrix3, Vector3, type Matrix4, type Texture } from "three";
import { DIFSurfaceFlags } from "../dif/dif";
import type { DIFModel } from "../dif/difLoader";
import { torqueVecToThree } from "../scene/coordinates";
import { texturePixels } from "../texturePixels";
import {
  sampleTerrainLightTexture,
  type InteriorTerrainEmitter,
} from "./interiorTerrainEmitters";

const pointAxis = new Vector3();

/** Estimate one diffuse bounce from illuminated exterior surfaces near a
 * fixture. The atlas records the incident light and the paint tints the
 * reflected light. Restricting this to nearby fixtures leaves the scene's
 * broad ambient and daylight to their own lighting passes. */
export function collectInteriorTerrainBounce(
  model: DIFModel,
  world: Matrix4,
  albedos: ReadonlyMap<string, Texture>,
  direct: readonly InteriorTerrainEmitter[],
  alarm: boolean,
  fixtures: ReadonlySet<string>,
): InteriorTerrainEmitter[] {
  if (!direct.length) return [];
  const { interior } = model;
  const indices = alarm
    ? interior.alarmLightMapIndices
    : interior.normalLightMapIndices;
  const normalMatrix = new Matrix3().getNormalMatrix(world);
  const sample = new Vector3(),
    normal = new Vector3();
  const a = new Vector3(),
    b = new Vector3(),
    c = new Vector3();
  const ab = new Vector3(),
    ac = new Vector3();
  const toSurface = new Vector3();
  const paint = new Color(),
    light = new Color();
  const output: InteriorTerrainEmitter[] = [];
  const uv = (plane: readonly number[]) =>
    // sample is in swizzled DIF-local coordinates here.
    sample.z * plane[0] + sample.x * plane[1] + sample.y * plane[2] + plane[3];

  for (const [i, surface] of interior.surfaces.entries()) {
    if (!(surface.flags & DIFSurfaceFlags.OutsideVisible)) continue;
    const atlas = model.lightMaps[indices[i]];
    const path = interior.materialNames[surface.textureIndex];
    if (fixtures.has(path)) continue;
    const albedo = albedos.get(path);
    if (!albedo || !atlas) continue;
    const plan = interior.planes[surface.planeIndex & 0x7fff];
    torqueVecToThree(interior.normals[plan.normalIndex], normal);
    if (surface.planeIndex & 0x8000) normal.negate();
    normal.applyNormalMatrix(normalMatrix);
    const [lu, lv] = surface.lightMapTexGen;
    const [au, av] = interior.texGen[surface.texGenIndex];
    const point = (index: number, out: Vector3) =>
      torqueVecToThree(
        interior.points[interior.windings[surface.windingStart + index]],
        out,
      );
    for (let j = 2; j < surface.windingCount; j++) {
      point(j - 2, a);
      point(j - 1, b);
      point(j, c);
      sample
        .copy(a)
        .add(b)
        .add(c)
        .multiplyScalar(1 / 3);
      const center = sample.clone().applyMatrix4(world);
      let incident = 0;
      for (const lamp of direct) {
        toSurface.subVectors(center, lamp.center);
        const t = Math.max(
          -lamp.halfLength,
          Math.min(lamp.halfLength, toSurface.dot(lamp.axis)),
        );
        toSurface.addScaledVector(lamp.axis, -t);
        const distance = toSurface.length();
        if (distance < 0.3 || distance >= lamp.radius) continue;
        const exits = Math.max(0, lamp.normal.dot(toSurface) / distance);
        const enters = Math.max(0, -normal.dot(toSurface) / distance);
        const fade = 1 - distance / lamp.radius;
        // The lightmap measures all the lights that reached this face. Use
        // proximity as a gate, while favoring faces directly facing a lamp.
        incident = Math.max(incident, (0.33 + 0.67 * exits * enters) * fade);
      }
      if (incident < 0.025) continue;
      const pixels = texturePixels(atlas);
      if (!pixels) continue;
      sampleTerrainLightTexture(pixels, uv(lu), uv(lv), light);
      light.convertSRGBToLinear();
      if (Math.max(light.r, light.g, light.b) < 0.12) continue;
      const paintPixels = texturePixels(albedo);
      if (!paintPixels) continue;
      sampleTerrainLightTexture(paintPixels, uv(au), uv(av), paint, true);
      paint.convertSRGBToLinear();

      a.applyMatrix4(world);
      b.applyMatrix4(world);
      c.applyMatrix4(world);
      const area =
        ab.subVectors(b, a).cross(ac.subVectors(c, a)).length() * 0.5;
      const radius = 3.5 + Math.min(3, Math.sqrt(area) * 0.56);
      const gain = 0.75 * incident * Math.min(1, area / 4);
      const radiance = paint.clone().multiply(light).multiplyScalar(gain);
      if (Math.max(radiance.r, radiance.g, radiance.b) < 0.0002) continue;
      output.push({
        center,
        normal: normal.clone(),
        axis: pointAxis,
        halfLength: 0,
        radius,
        radiance,
      });
    }
  }
  return output;
}
