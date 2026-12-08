import { expect, it } from "vitest";
import { createRuntime } from "../torqueScript/runtime";
import { terrainParticleColors } from "./terrainProperties";

it("uses the shipped property scripts and honors per-mission material mappings", () => {
  const { call, state } = createRuntime();
  const native = terrainParticleColors("GMD.GrassMixed");
  expect(native?.length).toBe(4);
  call(
    "addMaterialMapping",
    "terrain/GMD.GrassMixed",
    "sound: 1",
    "color: 0.2 0.3 0.4 0.8 0.1",
  );
  const [start, end] = terrainParticleColors(
    "Terrain\\GMD.GrassMixed",
    state.materialColors,
  )!;
  expect(start).toEqual({ r: 0.2, g: 0.3, b: 0.4, a: 0.8 });
  expect(end.a).toBe(0.1);
  call("addMaterialMapping", "terrain/renamed", "color: 0.5 0 1 0 1");
  expect(terrainParticleColors("renamed", state.materialColors)?.[0].r).toBe(
    0.5,
  );
  expect(
    terrainParticleColors("renamed", createRuntime().state.materialColors),
  ).toBeUndefined();
  expect(terrainParticleColors("GMD.GrassMixed")).toEqual(native);
});
