import {
  Box3,
  Mesh,
  MeshStandardMaterial,
  PlaneGeometry,
  Vector3,
} from "three";
import { expect, it } from "vitest";
import { rockChipPlacements } from "./rockCover";

const paint = new MeshStandardMaterial({ name: "lava/lavarock03" });

it("keeps a fractured ledge registered to the paint on a stretched, mirrored wall", () => {
  const wall = new Mesh(new PlaneGeometry(42, 35), paint);
  const uv = wall.geometry.getAttribute("uv");
  const atlas = uv.clone();
  for (let i = 0; i < uv.count; i++)
    atlas.setXY(i, 0.2 + 0.3 * uv.getX(i), 0.6 + 0.1 * uv.getY(i));
  wall.geometry.setAttribute("uv1", atlas);
  wall.position.set(11, 8, -37);
  wall.rotation.set(-0.16, 0.7, 0.09);
  wall.scale.set(-1.4, 0.85, 1.1);
  wall.updateMatrixWorld();
  const bounds = new Box3().setFromObject(wall);
  const { chips, origin } = rockChipPlacements([wall], bounds);
  expect(chips.shelf.length).toBeGreaterThan(0);
  expect(chips.pebbles.length + chips.flakes.length).toBe(0);
  for (const { matrix, shelf } of chips.shelf) {
    const [u, v] = shelf!.paint;
    const [lightU, lightV] = shelf!.light!;
    for (const [x, z] of [
      [0, 0],
      [0.13, -0.17],
      [-0.2, 0.19],
    ]) {
      const hostPoint = wall.worldToLocal(
        new Vector3(x, 0, z).applyMatrix4(matrix).add(origin),
      );
      const plane = new Vector3(x, z, 1);
      expect(lightU.dot(plane)).toBeCloseTo(
        0.2 + 0.3 * (hostPoint.x / 42 + 0.5),
      );
      expect(lightV.dot(plane)).toBeCloseTo(
        0.6 + 0.1 * (hostPoint.y / 35 + 0.5),
      );
      expect(hostPoint.z).toBeCloseTo(0);
      expect(u.dot(plane)).toBeCloseTo(hostPoint.x / 42 + 0.5);
      expect(v.dot(plane)).toBeCloseTo(hostPoint.y / 35 + 0.5);
    }
  }
});

it("scatters both pebble shapes reproducibly on tops and leaves undersides clear", () => {
  const face = new Mesh(new PlaneGeometry(44, 40), paint);
  face.rotation.x = -Math.PI / 2;
  face.updateMatrixWorld();
  const bounds = new Box3().setFromObject(face);
  const { chips } = rockChipPlacements([face], bounds);
  expect(chips.pebbles.length).toBeGreaterThan(0);
  expect(chips.flakes.length).toBeGreaterThan(0);
  expect(chips.shelf).toHaveLength(0);
  expect(rockChipPlacements([face], bounds).chips).toEqual(chips);
  face.rotation.x = Math.PI / 2;
  face.updateMatrixWorld();
  expect(rockChipPlacements([face], bounds).chips).toEqual({
    pebbles: [],
    flakes: [],
    shelf: [],
  });
});
