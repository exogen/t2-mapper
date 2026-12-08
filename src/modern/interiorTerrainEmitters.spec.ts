import { readFileSync } from "node:fs";
import { Color, DataTexture, Matrix4, Vector3 } from "three";
import { expect, test } from "vitest";
import { createDIFModel, disposeDIFModel } from "../dif/difLoader";
import { interiorFixtureMask } from "./interiorFixtureMask";
import {
  collectInteriorTerrainEmitters,
  sampleTerrainLightTexture,
} from "./interiorTerrainEmitters";

import {
  getInteriorPaint,
  getResourceMap,
  getStandardDefinitionSourcePath,
  getStandardTextureResourceKey,
} from "../manifest";
function isExteriorTerrainFixture(path: string) {
  const key = getStandardTextureResourceKey("textures/" + path, false);
  const file = getResourceMap()[key] && getStandardDefinitionSourcePath(key);
  return !!(file && getInteriorPaint(file)?.exteriorFixture);
}
test("bright lens paint emits while metal surrounds and general exterior materials do not", () => {
  expect(isExteriorTerrainFixture("lush/BE_ELIG02")).toBe(true);
  expect(isExteriorTerrainFixture("lush/BE_ICOLIG01")).toBe(true);
  expect(isExteriorTerrainFixture("lush/BE_EWAL07")).toBe(false);
  expect(interiorFixtureMask(new Color(1, 0.94, 0.43))).toBe(1);
  expect(interiorFixtureMask(new Color(0.4, 0.38, 0.28))).toBe(0);
});

test("matches baked clamping and wraparound albedo sampling", () => {
  const pixels = {
    data: Uint8Array.of(255, 0, 0, 255, 0, 0, 255, 255),
    width: 2,
    height: 1,
  };
  const sample = new Color();
  sampleTerrainLightTexture(pixels, 1, 0.5, sample);
  expect(sample.toArray()).toEqual([0, 0, 1]);
  sampleTerrainLightTexture(pixels, 1, 0.5, sample, true);
  expect(sample.toArray()).toEqual([0.5, 0, 0.5]);
  sampleTerrainLightTexture(pixels, -0.75, 0.5, sample, true);
  expect(sample.toArray()).toEqual([1, 0, 0]);
});

test("places area lights along the RiverDance bridge's authored rails and posts", () => {
  const data = readFileSync(
    new URL(
      "../../docs/base/@vl2/interiors.vl2/interiors/bbrdgb.dif",
      import.meta.url,
    ),
  );
  const model = createDIFModel(
    data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
  );
  const atlas = {
    width: 1,
    height: 1,
    data: Uint8Array.of(255, 240, 200, 255),
  };
  for (const map of model.lightMaps) map.image = atlas;
  const lens = new DataTexture(Uint8Array.of(255, 233, 108, 255), 1, 1);
  const albedo = new Map(
    model.interior.materialNames
      .filter(isExteriorTerrainFixture)
      .map((path) => [path, lens] as const),
  );
  try {
    const transform = new Matrix4().makeRotationY(0.8).setPosition(10, 40, -30);
    const emitters = collectInteriorTerrainEmitters(
      model,
      transform,
      albedo,
      false,
      new Set(albedo.keys()),
    );
    expect(emitters).toHaveLength(12);
    const rails = emitters.filter(({ halfLength }) => halfLength > 7);
    const posts = emitters.filter(({ center }) => center.y > 42);
    expect(rails).toHaveLength(4);
    expect(posts).toHaveLength(8);
    const railAxis = new Vector3(1, 0, 0).transformDirection(transform);
    for (const emitter of rails) {
      expect(Math.abs(emitter.axis.dot(railAxis))).toBeCloseTo(1);
      expect(emitter.axis.dot(emitter.normal)).toBeCloseTo(0);
      expect(emitter.halfLength).toBeCloseTo(8);
    }
    for (const { radiance, radius } of emitters) {
      expect(radiance.r).toBeGreaterThan(0.36);
      expect(radiance.g).toBeLessThan(radiance.r);
      expect(radiance.b).toBeLessThan(radiance.g * 0.3);
      expect(radius).toBeGreaterThan(6);
    }
    atlas.data.fill(0);
    expect(
      collectInteriorTerrainEmitters(
        model,
        transform,
        albedo,
        false,
        new Set(albedo.keys()),
      ),
    ).toHaveLength(0);
  } finally {
    lens.dispose();
    disposeDIFModel(model);
  }
});
