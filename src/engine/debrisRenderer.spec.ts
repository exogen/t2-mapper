import { expect, it, vi } from "vitest";
import { buildDTS } from "../dts/dtsBuilder";
import { createDTSTestShape } from "../dts/dtsTestFixtures";
import { DebrisSimulation } from "../particles/DebrisSimulation";
import type { DebrisEvent } from "../stream/debrisHistory";
import { DebrisRenderer } from "./debrisRenderer";
import { GameEngine } from "./gameEngine";
import * as staticMaterials from "./staticMaterials";

vi.mock("../assets/bitmapTextures", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../assets/bitmapTextures")>();
  const { Texture } = await import("three");
  return { ...actual, loadBitmapTextureInstance: () => new Texture() };
});

it("drops companion bindings for recycled debris and rebinds a live fragment", () => {
  const engine = new GameEngine();
  const release = vi.fn();
  const bind = vi
    .spyOn(staticMaterials, "bindShapeCompanionMaterials")
    .mockReturnValue(release);
  const renderer = new DebrisRenderer(
    1,
    () => false,
    () => undefined,
    engine.assetLoadingManager,
    engine,
  );
  renderer.models.set("pieces.dts", buildDTS(createDTSTestShape()));
  const simulation = new DebrisSimulation(
    () => ({ lifetime: 2 }),
    renderer.parts,
    () => null,
  );
  const event: DebrisEvent = {
    id: 0,
    time: 0,
    expires: 2,
    kind: "shape",
    dataBlockId: 1,
    shape: "pieces.dts",
    position: [0, 0, 10],
    rotation: [0, 0, 0, 1],
    normal: [0, 0, 1],
    gravity: -9.81,
  };
  try {
    simulation.update(0.032, [event]);
    renderer.update(simulation, 0.032, 0.032);
    const first = [...renderer.fragments.values()];
    expect(first).toHaveLength(1);
    expect(bind.mock.calls).toEqual([[engine, first[0].scene]]);

    simulation.clear();
    renderer.update(simulation, 0.032, 0.032);
    expect(release).toHaveBeenCalledOnce();

    simulation.update(0.032, [{ ...event, id: 1 }]);
    renderer.update(simulation, 0.032, 0.032);
    expect([...renderer.fragments.values()]).toEqual(first);
    expect(bind).toHaveBeenCalledTimes(2);
  } finally {
    renderer.dispose();
    simulation.clear();
    engine.releaseSceneAssets();
    bind.mockRestore();
  }
  expect(release).toHaveBeenCalledTimes(2);
});
