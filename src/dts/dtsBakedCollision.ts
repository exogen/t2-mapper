import {
  Box3,
  BufferGeometry,
  Float32BufferAttribute,
  Matrix4,
  type Object3D,
} from "three";
import {
  bindShapeCollisionFactory,
  ShapeCollisionMesh,
  updateCollisionWorldMatrix,
} from "./dtsCollision";

/** Exact source-local vertices and faces, in native hull order. The matrix
 * takes the hull's object coordinates to shape-local coordinates. */
export interface BakedShapeCollisionData {
  hulls: {
    matrix: number[];
    positions: number[];
    indices: number[];
    visible: boolean;
  }[];
  collision: number[];
  ray: number[];
}

interface BakedHull {
  matrix: Matrix4;
  geometry: BufferGeometry;
  visible: boolean;
}

export interface BakedShapeCollision {
  hulls: readonly BakedHull[];
  collision: readonly number[];
  ray: readonly number[];
  localBox: Box3;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function isNumbers(value: unknown): value is number[] {
  return Array.isArray(value) && value.every(Number.isFinite);
}

function areIndices(value: unknown, limit: number): value is number[] {
  return (
    Array.isArray(value) &&
    value.every((i) => Number.isInteger(i) && i >= 0 && i < limit)
  );
}

/** Read a companion's GLB extras. Undefined means the asset has no native hull payload. */
export function decodeBakedShapeCollision(
  value: unknown,
): BakedShapeCollision | undefined {
  if (value === undefined) return;
  if (
    !isRecord(value) ||
    !Array.isArray(value.hulls) ||
    !areIndices(value.collision, value.hulls.length) ||
    !areIndices(value.ray, value.hulls.length)
  )
    throw new Error("Invalid baked shape collider table");
  const hulls: BakedHull[] = [];
  const localBox = new Box3();
  try {
    for (const raw of value.hulls) {
      if (
        !isRecord(raw) ||
        !isNumbers(raw.matrix) ||
        raw.matrix.length !== 16 ||
        !isNumbers(raw.positions) ||
        !raw.positions.length ||
        raw.positions.length % 3 ||
        !areIndices(raw.indices, raw.positions.length / 3) ||
        !raw.indices.length ||
        raw.indices.length % 3 ||
        typeof raw.visible !== "boolean"
      )
        throw new Error("Invalid baked shape hull");
      const geometry = new BufferGeometry();
      geometry.setAttribute(
        "position",
        new Float32BufferAttribute(raw.positions, 3),
      );
      geometry.setIndex(raw.indices);
      geometry.computeBoundingBox();
      geometry.computeBoundingSphere();
      const matrix = new Matrix4().fromArray(raw.matrix);
      localBox.union(geometry.boundingBox!.clone().applyMatrix4(matrix));
      hulls.push({ geometry, matrix, visible: raw.visible });
    }
  } catch (error) {
    for (const { geometry } of hulls) geometry.dispose();
    throw error;
  }
  return { hulls, collision: value.collision, ray: value.ray, localBox };
}

export function disposeBakedShapeCollision(
  collision: BakedShapeCollision | undefined,
): void {
  collision?.hulls.forEach(({ geometry }) => geometry.dispose());
}

class BakedShapeCollisionMesh extends ShapeCollisionMesh {
  override readonly staticPose: NonNullable<ShapeCollisionMesh["staticPose"]>;
  private readonly hull: BakedHull;

  constructor(pose: BakedShapeCollisionMesh["staticPose"], hull: BakedHull) {
    super(hull.geometry);
    this.staticPose = pose;
    this.hull = hull;
    this.visible = hull.visible;
    this.updateForCollision();
  }

  updateForCollision(updatedTransforms?: Set<Object3D>): boolean {
    const { root } = this.staticPose;
    updateCollisionWorldMatrix(root, updatedTransforms);
    this.matrixWorld.multiplyMatrices(root.matrixWorld, this.hull.matrix);
    return this.hull.visible;
  }
}

/** Bind shared geometry to the placement of one render or headless instance. */
export function bindBakedShapeCollision(
  root: Object3D,
  collision: BakedShapeCollision,
): void {
  const pose = { root, localBox: collision.localBox };
  bindShapeCollisionFactory(root, (type, query) => {
    const indices =
      type === "TSStatic" || query === "collision"
        ? collision.collision
        : collision.ray;
    return indices.map(
      (index) => new BakedShapeCollisionMesh(pose, collision.hulls[index]),
    );
  });
}
