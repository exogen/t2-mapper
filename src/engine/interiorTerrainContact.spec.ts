import {
  DataTexture,
  DataUtils,
  Mesh,
  MeshBasicMaterial,
  PlaneGeometry,
} from "three";
import { afterEach, expect, it } from "vitest";
import { setTerrainCollisionData } from "../collision/terrainCollision";
import { TERRAIN_SIZE, type TerrainFile } from "../terrain";
import { createFoliageGround } from "./foliageGround";
import {
  bakeInteriorTerrainContact,
  paintInteriorTerrainContact,
  traceInteriorTerrainContacts,
} from "./interiorTerrainContact";

const terrain: TerrainFile = {
  version: 1,
  minHeight: 160,
  maxHeight: 160,
  heightMap: new Uint16Array(TERRAIN_SIZE ** 2).fill(160),
  textureNames: ["Grass"],
  alphaMaps: [new Uint8Array(TERRAIN_SIZE ** 2).fill(255)],
};

afterEach(() => setTerrainCollisionData(null));

it("traces transformed vertical contacts and rejects elevated or coplanar floors", () => {
  setTerrainCollisionData({ heightMap: terrain.heightMap, squareSize: 8 });
  const geometry = new PlaneGeometry(6, 4);
  const material = new MeshBasicMaterial();
  const wall = new Mesh(geometry, material);
  wall.position.set(-0.5, 5.5, 1);
  const floor = new Mesh(geometry, material);
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = 5;
  const bridge = new Mesh(geometry, material);
  bridge.rotation.x = -Math.PI / 2;
  bridge.position.y = 5.3;
  for (const mesh of [wall, floor, bridge]) mesh.updateMatrixWorld(true);

  const result = traceInteriorTerrainContacts([floor, bridge, wall]);
  expect(result.meshes).toEqual(new Set([wall]));
  const endpoints = result.segments.flatMap(({ start, end }) => [start, end]);
  expect(Math.min(...endpoints.map(({ x }) => x))).toBeCloseTo(-3.5);
  expect(Math.max(...endpoints.map(({ x }) => x))).toBeCloseTo(2.5);
  for (const point of endpoints) {
    expect(point.y).toBeCloseTo(5);
    expect(point.z).toBeCloseTo(1);
  }
  geometry.dispose();
  material.dispose();
});

it("encodes actual linear ground paint and falls off with distance on the patch", () => {
  const squareSize = 8;
  setTerrainCollisionData({ heightMap: terrain.heightMap, squareSize });
  const geometry = new PlaneGeometry(6, 4);
  const wall = new Mesh(geometry, new MeshBasicMaterial());
  wall.position.set(0, 5, -0.4);
  wall.updateMatrixWorld(true);
  const { segments } = traceInteriorTerrainContacts([wall]);

  const albedo = new DataTexture(new Uint8Array([48, 96, 24, 255]), 1, 1);
  const ground = createFoliageGround(terrain, squareSize, true, {
    textures: [albedo],
    surfaces: null,
  });
  const baked = bakeInteriorTerrainContact(segments)!;
  paintInteriorTerrainContact(baked, ground);
  const { width, height } = baked.texture.image;
  const data = baked.texture.image.data as Uint16Array;
  const sample = (x: number, z: number) => {
    const col = Math.floor((x - baked.bounds.x) * baked.bounds.z * width);
    const row = Math.floor((z - baked.bounds.y) * baked.bounds.w * height);
    return Array.from(
      data.subarray((row * width + col) * 4, (row * width + col) * 4 + 4),
      DataUtils.fromHalfFloat,
    );
  };
  const seam = sample(0, -0.4);
  const offset = sample(0, 0.6);
  const { color } = ground.sample(0, 0, 0, 0, true);
  expect(seam[0]).toBeCloseTo(color.r, 4);
  expect(seam[1]).toBeCloseTo(color.g, 4);
  expect(seam[2]).toBeCloseTo(color.b, 4);
  expect(baked.heights.x + seam[3]).toBeCloseTo(5, 1);
  expect(seam[3] - offset[3]).toBeCloseTo(0.48, 1);
  expect(sample(0, 1.74)[3]).toBe(-8192);

  setTerrainCollisionData({
    heightMap: terrain.heightMap,
    squareSize,
    emptySquareRuns: [127 | (128 << 8) | (1 << 16)],
  });
  const aroundHole = bakeInteriorTerrainContact(segments)!;
  const holeImage = aroundHole.texture.image;
  const holeData = holeImage.data as Uint16Array;
  const holeCol = Math.floor(
    (1 - aroundHole.bounds.x) * aroundHole.bounds.z * holeImage.width,
  );
  const holeRow = Math.floor(
    (-0.5 - aroundHole.bounds.y) * aroundHole.bounds.w * holeImage.height,
  );
  expect(
    DataUtils.fromHalfFloat(
      holeData[4 * (holeRow * holeImage.width + holeCol) + 3],
    ),
  ).toBe(-8192);
  albedo.dispose();
  baked.texture.dispose();
  aroundHole.texture.dispose();
  wall.geometry.dispose();
  wall.material.dispose();
});
