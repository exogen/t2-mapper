import {
  Box3,
  DataTexture,
  DataUtils,
  HalfFloatType,
  Line3,
  LinearFilter,
  RGBAFormat,
  Vector2,
  Vector3,
  Vector4,
  type BufferGeometry,
  type Mesh,
} from "three";
import { ExtendedTriangle } from "three-mesh-bvh";
import {
  terrainHeightAt,
  terrainHoleAt,
  terrainTrianglesInBox,
} from "../collision/terrainCollision";
import type { FoliageGround } from "./foliageGround";

const intersectionTolerance = 1e-5;
const contactReach = 2;
const nominalTexelSize = 0.085;
const maxDimension = 512;
export const invalidContactHeight = DataUtils.toHalfFloat(-8192);

export interface InteriorTerrainContactPatch {
  texture: DataTexture;
  bounds: Vector4;
  heights: Vector2;
}

/** Trace actual seams against the native terrain triangles, including on
 * vertical walls. Detached and coplanar faces do not produce a seam. */
export function traceInteriorTerrainContacts<T extends Mesh<BufferGeometry>>(
  candidates: readonly T[],
): { segments: Line3[]; meshes: Set<T> } {
  const segments: Line3[] = [];
  const meshes = new Set<T>();
  const face = new ExtendedTriangle();
  const terrain = new ExtendedTriangle();
  const bounds = new Box3();
  const normal = new Vector3();
  const groundNormal = new Vector3();
  const line = new Line3();
  const ground: number[] = [];
  const facePoints = [face.a, face.b, face.c];

  for (const mesh of candidates) {
    const geometry = mesh.geometry;
    const position = geometry.getAttribute("position");
    const index = geometry.index;
    const count = index?.count ?? position.count;
    for (let i = 0; i + 2 < count; i += 3) {
      for (let j = 0; j < 3; j++)
        facePoints[j]
          .fromBufferAttribute(position, index?.getX(i + j) ?? i + j)
          .applyMatrix4(mesh.matrixWorld);
      face.getNormal(normal);
      if (normal.lengthSq() < 0.5) continue;
      bounds.setFromPoints(facePoints).expandByScalar(intersectionTolerance);
      ground.length = 0;
      // Native terrain X maps to Three Z, and native Y to Three X.
      terrainTrianglesInBox(
        bounds.min.z,
        bounds.min.x,
        bounds.max.z,
        bounds.max.x,
        ground,
        undefined,
        { min: bounds.min.y, max: bounds.max.y },
      );

      face.needsUpdate = true;
      for (let j = 0; j < ground.length; j += 9) {
        terrain.a.fromArray(ground, j);
        terrain.b.fromArray(ground, j + 3);
        terrain.c.fromArray(ground, j + 6);
        terrain.getNormal(groundNormal);
        if (Math.abs(normal.dot(groundNormal)) > 1 - 1e-9) continue;
        terrain.needsUpdate = true;
        if (!face.intersectsTriangle(terrain, line)) continue;
        if (
          (line.end.x - line.start.x) ** 2 + (line.end.z - line.start.z) ** 2 <
          intersectionTolerance ** 2
        )
          continue;
        segments.push(line.clone());
        meshes.add(mesh);
      }
    }
  }
  return { segments, meshes };
}

/** Cache the distance-weighted terrain height around the fixed geometry. */
export function bakeInteriorTerrainContact(
  segments: readonly Line3[],
): InteriorTerrainContactPatch | undefined {
  if (segments.length === 0) return;
  const bounds = new Box3();
  for (const { start, end } of segments)
    bounds.expandByPoint(start).expandByPoint(end);
  bounds.expandByScalar(contactReach + nominalTexelSize);
  const span = bounds.getSize(new Vector3());
  const texelSize = Math.max(
    nominalTexelSize,
    span.x / maxDimension,
    span.z / maxDimension,
  );
  const width = Math.ceil(span.x / texelSize);
  const height = Math.ceil(span.z / texelSize);
  const minX = bounds.min.x;
  const minZ = bounds.min.z;
  const nearest = new Float32Array(width * height).fill(Infinity);

  for (const { start, end } of segments) {
    const dx = end.x - start.x;
    const dz = end.z - start.z;
    const lengthSquared = dx ** 2 + dz ** 2;
    if (lengthSquared <= intersectionTolerance ** 2) continue;
    const x0 = Math.max(
      0,
      Math.floor((Math.min(start.x, end.x) - contactReach - minX) / texelSize),
    );
    const x1 = Math.min(
      width - 1,
      Math.floor((Math.max(start.x, end.x) + contactReach - minX) / texelSize),
    );
    const z0 = Math.max(
      0,
      Math.floor((Math.min(start.z, end.z) - contactReach - minZ) / texelSize),
    );
    const z1 = Math.min(
      height - 1,
      Math.floor((Math.max(start.z, end.z) + contactReach - minZ) / texelSize),
    );

    for (let iz = z0; iz <= z1; iz++) {
      const offsetZ = minZ + (iz + 0.5) * texelSize - start.z;
      for (let ix = x0; ix <= x1; ix++) {
        const offsetX = minX + (ix + 0.5) * texelSize - start.x;
        const along = Math.min(
          1,
          Math.max(0, (offsetX * dx + offsetZ * dz) / lengthSquared),
        );
        const distanceSquared =
          (offsetX - along * dx) ** 2 + (offsetZ - along * dz) ** 2;
        const i = iz * width + ix;
        nearest[i] = Math.min(nearest[i], distanceSquared);
      }
    }
  }

  const originY = (bounds.min.y + bounds.max.y) / 2;
  const data = new Uint16Array(width * height * 4);
  let highest = bounds.max.y - nominalTexelSize;
  let hasContact = false;
  for (let iz = 0; iz < height; iz++) {
    const z = minZ + (iz + 0.5) * texelSize;
    for (let ix = 0; ix < width; ix++) {
      const j = iz * width + ix;
      const i = j * 4;
      data[i + 3] = invalidContactHeight;
      if (nearest[j] > contactReach ** 2) continue;
      const x = minX + (ix + 0.5) * texelSize;
      if (terrainHoleAt(z, x)) continue;
      const h = terrainHeightAt(z, x);
      if (h === null) continue;
      data[i + 3] = DataUtils.toHalfFloat(
        h - originY - 0.48 * Math.sqrt(nearest[j]),
      );
      highest = Math.max(highest, h + contactReach);
      hasContact = true;
    }
  }
  if (!hasContact) return;
  const texture = new DataTexture(
    data,
    width,
    height,
    RGBAFormat,
    HalfFloatType,
  );
  texture.minFilter = texture.magFilter = LinearFilter;
  texture.name = "Interior terrain contact";
  texture.needsUpdate = true;
  return {
    texture,
    bounds: new Vector4(
      minX,
      minZ,
      1 / (width * texelSize),
      1 / (height * texelSize),
    ),
    heights: new Vector2(originY, highest),
  };
}

/** Fall back to unlit paint if the terrain render is unavailable. */
export function paintInteriorTerrainContact(
  { texture, bounds }: InteriorTerrainContactPatch,
  ground: FoliageGround,
) {
  const { width, height } = texture.image;
  const data = texture.image.data as Uint16Array;
  const dx = 1 / (width * bounds.z);
  const dz = 1 / (height * bounds.w);
  for (let iz = 0; iz < height; iz++) {
    const z = bounds.y + (iz + 0.5) * dz;
    for (let ix = 0; ix < width; ix++) {
      const i = (iz * width + ix) * 4;
      if (data[i + 3] === invalidContactHeight) continue;
      const x = bounds.x + (ix + 0.5) * dx;
      const { color } = ground.sample(x, z, 0, 0, true);
      data[i] = DataUtils.toHalfFloat(color.r);
      data[i + 1] = DataUtils.toHalfFloat(color.g);
      data[i + 2] = DataUtils.toHalfFloat(color.b);
    }
  }
}
