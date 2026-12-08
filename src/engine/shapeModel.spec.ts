import { expect, it, vi } from "vitest";
import { collisionState } from "../collision/collisionContext";
import { castWorldRay } from "../collision/worldCollision";
import { buildDTS } from "../dts/dtsBuilder";
import {
  createDTSCollisionTestShape,
  createDTSTestShape,
} from "../dts/dtsTestFixtures";
import { DTSMaterialFlags, DTSPrimitiveFlags } from "../dts/dtsTypes";
import { FramePriority } from "./framePriority";
import type { FrameContext } from "./frameScheduler";
import { GameEngine } from "./gameEngine";
import { createShapeModel } from "./shapeModel";

vi.mock("./imageStateAnimation", () => ({
  createImageStateAnimation: () => ({ dispose: () => {} }),
}));

it("registers collision only when the shape is a world object", () => {
  const data = createDTSCollisionTestShape();
  for (const mesh of data.meshes)
    for (const primitive of mesh.primitives)
      primitive.material |= DTSPrimitiveFlags.NoMaterial;
  const options = {
    model: buildDTS(data),
    shapeName: "collision-test",
    type: "StaticShape" as const,
    anisotropy: 1,
  };
  const engine = new GameEngine();
  const world = collisionState();
  const cast = () =>
    castWorldRay([-5, 0, 0], [5, 0, 0], { includeStatics: true });

  const image = createShapeModel(engine, { ...options, imageSlot: 0 });
  try {
    expect(cast()).toBeNull();
    expect(world.playerShapes.size).toBe(0);
  } finally {
    image.dispose();
  }

  const placed = createShapeModel(engine, options);
  try {
    expect(cast()?.source).toBe("static");
    expect(world.playerShapes.size).toBe(1);
  } finally {
    placed.dispose();
  }
  expect(cast()).toBeNull();
  expect(world.playerShapes.size).toBe(0);
});

it("only ticks unanimated shapes if their authored IFLs need a clock", () => {
  const engine = new GameEngine();
  const shape = (data: ReturnType<typeof createDTSTestShape>) =>
    createShapeModel(engine, {
      model: buildDTS(data),
      shapeName: "clock-test",
      type: "TSStatic",
      anisotropy: 1,
    });
  const data = createDTSTestShape();
  data.materials[0].flags = DTSMaterialFlags.IflMaterial;
  data.iflMaterials = [
    {
      nameIndex: data.names.push("test.ifl") - 1,
      materialSlot: 0,
      firstFrame: 0,
      firstFrameOffTimeIndex: 0,
      numFrames: 3,
    },
  ];
  const still = shape(createDTSTestShape());
  const withIFL = shape(data);
  try {
    expect(withIFL.scene.imageAnimations).toHaveLength(0);
    engine.scheduler.run(FramePriority.ShapeAnimation, {
      delta: 0.05,
    } as FrameContext);
    expect(still.scene.time).toBeNull();
    expect(withIFL.scene.time).toBe(0.05);
  } finally {
    still.dispose();
    withIFL.dispose();
  }
});
