import { BoxGeometry, Color, Mesh, MeshBasicMaterial, Vector3 } from "three";
import { afterEach, expect, it } from "vitest";
import { setTerrainCollisionData } from "../collision/terrainCollision";
import {
  clearWorldColliders,
  registerInteriorCollider,
} from "../collision/worldCollision";
import { TERRAIN_SIZE } from "../terrain";
import { bakeTerrainFixtureLightmap } from "./terrainFixtureLightmap";

afterEach(() => {
  clearWorldColliders();
  setTerrainCollisionData(null);
});

it("bakes colored light along the strip, with no spill behind it or through walls", () => {
  setTerrainCollisionData({
    heightMap: new Uint16Array(TERRAIN_SIZE * TERRAIN_SIZE),
    squareSize: 8,
  });
  const strip = {
    center: new Vector3(0, 3.5, 0),
    normal: new Vector3(1, 0, 0),
    axis: new Vector3(0, 0, 1),
    halfLength: 5,
    radius: 12,
    radiance: new Color(0.9, 0.48, 0.12),
  };
  const read = (sources = [strip]) => {
    const bake = bakeTerrainFixtureLightmap(sources, {
      minX: -1024,
      minZ: -1024,
      size: 2048,
    })!;
    while (!bake.step(100)) {
      // Finish all rows before sampling.
    }
    const texture = bake.finish()!;
    const { width, height } = texture.image;
    const data = texture.image.data as Uint8Array;
    texture.dispose();
    return (x: number, z: number) => {
      const col = Math.floor((x - bake.bounds.x) * bake.bounds.z * width);
      const row = Math.floor((z - bake.bounds.y) * bake.bounds.w * height);
      if (col < 0 || col >= width || row < 0 || row >= height) return [0, 0, 0];
      const i = (row * width + col) * 4;
      return [data[i], data[i + 1], data[i + 2]];
    };
  };
  const clear = read();
  const [r, g, b] = clear(3, 0);
  expect(r).toBeGreaterThan(g);
  expect(g).toBeGreaterThan(b);
  expect(b).toBeGreaterThan(0);
  expect(clear(3, 4)).toEqual(clear(3, 0));
  expect(clear(-3, 0)).toEqual([0, 0, 0]);
  expect(clear(18, 0)).toEqual([0, 0, 0]);
  expect(clear(7, 0)[0]).toBeGreaterThan(0);

  const dim = { ...strip, radiance: new Color(0.0004, 0.0002, 0.0001) };
  expect(read([dim])(3, 0)).toEqual([0, 0, 0]);
  expect(read(Array.from({ length: 20 }, () => dim))(3, 0)[0]).toBeGreaterThan(
    0,
  );

  const wall = new Mesh(new BoxGeometry(0.8, 6, 20), new MeshBasicMaterial());
  wall.position.set(5, 3, 0);
  wall.updateWorldMatrix(true, false);
  registerInteriorCollider("wall", [wall]);
  const shadowed = read();
  expect(shadowed(7, 0)).toEqual([0, 0, 0]);
  expect(shadowed(3, 0)).toEqual(clear(3, 0));
  wall.geometry.dispose();
  wall.material.dispose();
});
