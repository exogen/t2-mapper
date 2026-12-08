import { copyFile, mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Box3, Group, Mesh, Vector3 } from "three";
import {
  getActualResourceKey,
  getAssetCompanionPath,
  getWinningSourcePath,
} from "../manifest";
import { ASSET_BASE_DIR, shapeResourcePath } from "../resourcePaths";
import { createDIFTestBuffer } from "../dif/difTestFixtures";
import { createDTSTestBuffer } from "../dts/dtsTestFixtures";
import { DTSLoader } from "../dts/dtsLoader";
import { bindBakedShapeCollision } from "../dts/dtsBakedCollision";
import {
  getDTSCollisionMeshes,
  getShapeCollisionMeshes,
  type ShapeCollisionMesh,
} from "../dts/dtsCollision";
import { loadBakedShapeCollision, loadDtsScene } from "../dts/nodeDts";
import {
  interiorPlacement,
  streamEntityPlacement,
  SHAPE_MODEL_ROTATION_Y,
} from "./placement";
import { createDIFModel } from "../dif/difLoader";
import {
  interiorColliderMeshes,
  staticShapeColliderMeshes,
} from "./colliderPolicy";
import { IDENTITY_MATRIX } from "../scene/types";
import { describe, expect, it } from "vitest";
import { HeadlessWorld, type WorldEntity } from "./headlessWorld";
import {
  getColliderDump,
  playerTrianglesInBox,
  pointObstructed,
  registerInteriorCollider,
  registerStaticShapeCollider,
} from "../collision/worldCollision";
import { getWaterBodies } from "../collision/waterLevel";

/**
 * Force fields are the cheapest collider to test with: they need no
 * GLB, just a position and dimensions, so these run without assets.
 */
function field(
  id: string,
  ghostIndex: number,
  dims: [number, number, number],
): WorldEntity {
  return {
    id,
    ghostIndex,
    className: "ForceFieldBare",
    position: [0, 0, 0],
    rotation: [0, 0, 0, 1],
    forceFieldData: { dimensions: dims },
  };
}

describe("HeadlessWorld slot reuse", () => {
  it("re-registers when a ghost slot changes occupant", async () => {
    // Ghost indices are SLOTS. The engine frees one on destroy and
    // hands it to whatever spawns next, so "same slot" does not mean
    // "same object" — measured on s5-damnation, ghost 91 goes from a
    // projectile to a deployed inventory station. Keying on the slot
    // alone meant the newcomer never registered and the old geometry
    // stayed behind at the old size, forever.
    const world = new HeadlessWorld();

    await world.sync([field("100", 5, [10, 10, 10])]);
    const first = await world.run(() => getColliderDump());
    expect(first).toHaveLength(1);
    expect(first[0].worldBoxMax).toEqual([10, 10, 10]);

    // Same slot, DIFFERENT object.
    await world.sync([field("200", 5, [50, 50, 50])]);
    const second = await world.run(() => getColliderDump());
    expect(second).toHaveLength(1);
    expect(second[0].id).toBe("200");
    expect(second[0].worldBoxMax).toEqual([50, 50, 50]);
  });

  it("leaves an unchanged occupant alone", async () => {
    const world = new HeadlessWorld();
    await world.sync([field("100", 5, [10, 10, 10])]);
    await world.sync([field("100", 5, [10, 10, 10])]);
    const dump = await world.run(() => getColliderDump());
    expect(dump).toHaveLength(1);
    expect(dump[0].worldBoxMax).toEqual([10, 10, 10]);
  });

  it("repositions a streamed force field within the same lifetime", async () => {
    const world = new HeadlessWorld();
    const initial = {
      ...field("100", 5, [4, 5, 6]),
      position: [10, 20, 30],
    } satisfies WorldEntity;
    await world.sync([initial]);
    expect((await world.run(() => getColliderDump()))[0].worldBoxMin).toEqual([
      20, 30, 10,
    ]);

    await world.sync([{ ...initial, position: [40, 50, 60] }]);
    const dump = await world.run(() => getColliderDump());
    expect(dump[0].worldBoxMin).toEqual([50, 60, 40]);
    expect(dump[0].worldBoxMax).toEqual([54, 65, 46]);
  });

  it("drops a collider whose slot empties", async () => {
    const world = new HeadlessWorld();
    await world.sync([field("100", 5, [10, 10, 10])]);
    await world.sync([]);
    expect(await world.run(() => getColliderDump())).toHaveLength(0);
  });

  it("tracks several slots independently", async () => {
    const world = new HeadlessWorld();
    await world.sync([
      field("100", 5, [10, 10, 10]),
      field("101", 6, [20, 20, 20]),
    ]);
    // Slot 5 recycles; slot 6 does not.
    await world.sync([
      field("200", 5, [30, 30, 30]),
      field("101", 6, [20, 20, 20]),
    ]);
    const dump = await world.run(() => getColliderDump());
    const byEntity = new Map(dump.map((d) => [d.id, d.worldBoxMax]));
    expect(byEntity.has("100")).toBe(false);
    expect(byEntity.get("200")).toEqual([30, 30, 30]);
    expect(byEntity.get("101")).toEqual([20, 20, 20]);
  });

  it("replaces a water body when its slot is recycled", async () => {
    const water = (id: string, ghostIndex: number, z: number): WorldEntity => ({
      id,
      ghostIndex,
      className: "WaterBlock",
      sceneData: {
        className: "WaterBlock",
        ghostIndex,
        transform: {
          elements: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
          position: { x: 0, y: 0, z },
        },
        scale: { x: 100, y: 100, z: 0 },
        surfaceName: "",
        envMapName: "",
        surfaceOpacity: 1,
        waveMagnitude: 0,
        envMapIntensity: 0,
        liquidType: 0,
      },
    });

    const world = new HeadlessWorld();
    await world.sync([water("100", 7, 50)]);
    expect(await world.run(() => getWaterBodies())).toHaveLength(1);
    expect((await world.run(() => getWaterBodies()))[0].surfaceZ).toBe(50);

    await world.sync([water("200", 7, 90)]);
    const bodies = await world.run(() => getWaterBodies());
    expect(bodies).toHaveLength(1);
    expect(bodies[0].surfaceZ).toBe(90);
  });
});

describe("HeadlessWorld native DTS collision", () => {
  it.each(["TSStatic", "StaticShape"])(
    "loads tree collision for %s with browser-equivalent placement",
    async (type) => {
      const root = await mkdtemp(path.join(tmpdir(), "native-dts-collision-"));
      try {
        const name = "borg18.dts";
        const file = path.join(
          root,
          getWinningSourcePath(getActualResourceKey(shapeResourcePath(name))),
        );
        const buffer = createDTSTestBuffer(
          24,
          type === "TSStatic" ? "Collision-1" : "LOS-9",
        );
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, new Uint8Array(buffer));
        const entity: WorldEntity = {
          id: "native",
          ghostIndex: 5,
          className: type,
          shapeHint: name,
          sceneData: { shapeName: name },
          position: [1, 2, 3],
          rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2],
          scale: [0.5, 2, 3],
        };
        const headlessWorld = new HeadlessWorld({ assetRoot: root });
        await headlessWorld.sync([entity]);
        expect(headlessWorld.stats().failedAssets).toBe(0);
        expect(headlessWorld.state.playerShapes.has("ghost:5")).toBe(
          type === "TSStatic",
        );
        const headless = await headlessWorld.run(() => getColliderDump());
        expect(headless).toHaveLength(1);

        const placement = streamEntityPlacement(entity);
        const group = new Group(),
          model = new Group();
        group.position.set(...placement.position);
        group.quaternion.set(...placement.rotation);
        group.scale.set(...entity.scale!);
        model.rotation.y = SHAPE_MODEL_ROTATION_Y;
        group.add(model);
        const instance = new DTSLoader().parse(buffer).scene.clone(true);
        model.add(instance);
        const browserWorld = new HeadlessWorld();
        await browserWorld.run(() =>
          registerStaticShapeCollider(
            "ghost:5",
            staticShapeColliderMeshes({ root: instance, type })!,
          ),
        );
        expect(await browserWorld.run(() => getColliderDump())).toEqual(
          headless,
        );
        await headlessWorld.sync([]);
        expect(headlessWorld.state.playerShapes.size).toBe(0);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

it.each([
  ["borg1.dts", 0, 0],
  ["borg5.dts", 0, 0],
  ["borg16.dts", 8, 68],
  ["borg18.dts", 8, 72],
  ["borg19.dts", 8, 90],
])(
  "registers the same placed %s hulls and player triangles from only its GLB",
  async (name, meshes, triangles) => {
    const root = await mkdtemp(path.join(tmpdir(), "baked-tree-collision-"));
    try {
      const source = getWinningSourcePath(
        getActualResourceKey(shapeResourcePath(name)),
      );
      const companion = getAssetCompanionPath(source, ".glb")!;
      const nativeRoot = path.join(root, "native");
      const modernRoot = path.join(root, "modern");
      for (const [assetRoot, asset] of [
        [nativeRoot, source],
        [modernRoot, companion],
      ]) {
        const destination = path.join(assetRoot, asset);
        await mkdir(path.dirname(destination), { recursive: true });
        await copyFile(path.join(ASSET_BASE_DIR, asset), destination);
      }
      const [dts, baked] = await Promise.all([
        loadDtsScene(path.join(nativeRoot, source)),
        loadBakedShapeCollision(path.join(modernRoot, companion)),
      ]);
      const localShape = new Group();
      expect(baked).toBeDefined();
      bindBakedShapeCollision(localShape, baked!);
      const hullData = (mesh: ShapeCollisionMesh) => {
        const visible = mesh.updateForCollision();
        const position = mesh.geometry.getAttribute("position");
        return {
          visible,
          // Signed zero is the same coordinate; JSON represents it as zero.
          matrix: mesh.matrixWorld.elements.map((n) => (n === 0 ? 0 : n)),
          positions: Array.from(position.array, (n) => (n === 0 ? 0 : n)),
          indices: mesh.geometry.index
            ? Array.from(mesh.geometry.index.array)
            : Array.from({ length: position.count }, (_, i) => i),
        };
      };
      for (const type of ["TSStatic", "ShapeBase"] as const)
        for (const query of ["collision", "ray"] as const)
          expect(
            getShapeCollisionMeshes(localShape, type, query).map(hullData),
          ).toEqual(getDTSCollisionMeshes(dts, type, query).map(hullData));

      const entity: WorldEntity = {
        id: "tree",
        ghostIndex: 5,
        className: "TSStatic",
        sceneData: { shapeName: name },
        position: [1, 2, 3],
        rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2],
        scale: [0.5, 2, 3],
      };
      const snapshot = async (assetRoot: string) => {
        const world = new HeadlessWorld({ assetRoot });
        await world.sync([entity]);
        expect(world.stats()).toMatchObject({
          failedAssets: 0,
          meshes,
          triangles,
        });
        return world.run(() => {
          const bounds = new Box3(
            new Vector3(-1000, -1000, -1000),
            new Vector3(1000, 1000, 1000),
          );
          const positions: number[] = [];
          playerTrianglesInBox(bounds, positions);
          expect(positions).toHaveLength(triangles * 9);
          return { dump: getColliderDump(), positions };
        });
      };
      const native = await snapshot(nativeRoot);
      const near = (values: number[]) =>
        values.map((value) => expect.closeTo(value, 12));
      expect(await snapshot(modernRoot)).toEqual({
        dump: native.dump.map((hull) => ({
          ...hull,
          matrixWorld: near(hull.matrixWorld),
          worldBoxMin: near(hull.worldBoxMin),
          worldBoxMax: near(hull.worldBoxMax),
        })),
        positions: near(native.positions),
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

describe("HeadlessWorld native DIF", () => {
  it("loads a DIF without a GLB and applies the same placement as the browser", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "native-dif-"));
    try {
      const name = "bbunk1.dif";
      const file = path.join(
        root,
        getWinningSourcePath(getActualResourceKey(`interiors/${name}`)),
      );
      const { buffer } = createDIFTestBuffer({
        collision: true,
        vehicleCollision: "box",
      });
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, new Uint8Array(buffer));
      const scene = {
        className: "InteriorInstance" as const,
        ghostIndex: 5,
        interiorFile: name,
        transform: { ...IDENTITY_MATRIX, position: { x: 1, y: 2, z: 3 } },
        scale: { x: 1, y: 2, z: 3 },
        showTerrainInside: false,
        skinBase: "base",
        alarmState: false,
      };
      const world = new HeadlessWorld({ assetRoot: root });
      await world.sync([
        {
          id: "native",
          ghostIndex: 5,
          className: "InteriorInstance",
          sceneData: scene,
        },
      ]);
      expect(world.stats().failedAssets).toBe(0);
      const headless = await world.run(() => getColliderDump());
      expect(headless).toHaveLength(1);
      expect(headless[0].worldBoxMin).toEqual([2, -3, 1]);
      expect(headless[0].worldBoxMax).toEqual([6, 3, 4]);
      const probeHulls = () => [
        pointObstructed([3, 4, 0], 0.1),
        pointObstructed([3, 4, 0], 0.1, { interiorHullType: "vehicle" }),
      ];
      expect(await world.run(probeHulls)).toEqual([true, false]);

      // Mirror InteriorInstance's component groups, using the shared loader.
      const browserWorld = new HeadlessWorld();
      const group = new Group();
      const placement = interiorPlacement(scene);
      group.position.set(...placement.position);
      group.quaternion.copy(placement.quaternion);
      group.scale.set(...placement.scale);
      const modelGroup = new Group();
      group.add(modelGroup);
      const model = createDIFModel(buffer);
      for (const mesh of model.surfaceMeshes)
        modelGroup.add(new Mesh(mesh.geometry, mesh.material));
      await browserWorld.run(() =>
        registerInteriorCollider(
          "ghost:5",
          interiorColliderMeshes(modelGroup, model),
        ),
      );
      expect(await browserWorld.run(() => getColliderDump())).toEqual(headless);
      expect(await browserWorld.run(probeHulls)).toEqual([true, false]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
