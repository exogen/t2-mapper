/**
 * Static-world collision registry in Torque space, bridging React-owned
 * scene geometry (interiors, force fields) and the non-React stream
 * engine — the same pattern as terrainHeight.ts.
 *
 * Mirrors Torque's Projectile::csmStaticCollisionMask sources: terrain,
 * interiors, and force fields. Dynamic objects (players, vehicles) are
 * intentionally absent — the real client never predicts those hits; the
 * server corrects them explicitly (ExplosionMask), which our ghost data
 * already carries as explodePosition.
 */
import {
  Box3,
  DoubleSide,
  Matrix4,
  Matrix3,
  Ray,
  Sphere,
  Triangle,
  Vector3,
} from "three";
import type { BufferGeometry, Mesh, Object3D } from "three";
import {
  DIFCollisionMesh,
  type DIFHullType,
  type DIFRayHit,
} from "../dif/difCollision";
import {
  ShapeCollisionMesh,
  castDTSHullRay,
  dtsCollisionShape,
  getDTSHullPlanes,
  updateCollisionWorldMatrix,
} from "../dts/dtsCollision";
import { INTERSECTED, MeshBVH, NOT_INTERSECTED } from "three-mesh-bvh";
import {
  castTerrainRay,
  terrainHeightAt,
  terrainHoleAt,
  terrainTrianglesInBox,
  type TriangleFacing,
  type Vec3,
} from "./terrainCollision";
import {
  collisionState,
  type CollisionState,
  type ForceFieldEntry,
  type InteriorEntry,
  type MeshCollider,
} from "./collisionContext";
import { torqueVecToThree, threeToTorque } from "../scene/coordinates";

export type { Vec3 };
export type { MeshCollider, InteriorEntry, ForceFieldEntry };

export interface WorldRayHit {
  /** Parametric position along the segment, 0..1. */
  t: number;
  /** Hit point in Torque space. */
  point: Vec3;
  /** Unit surface normal in Torque space, oriented against the ray. */
  normal: Vec3;
  source: "terrain" | "interior" | "forcefield" | "static";
  /** Container object hit, when applicable. Terrain has one object. */
  colliderId?: string;
}

// The registry's state lives in collisionContext so more than one world
// can exist in a process (see that module for why). These accessors
// keep the call sites below reading naturally.
const interiors = () => collisionState().interiors;
const staticShapes = () => collisionState().staticShapes;
const forceFields = () => collisionState().forceFields;

interface CollisionQueryBatch {
  colliders: Map<MeshCollider, boolean>;
  transforms: Set<Object3D>;
  /** Shape entries whose bounding sphere is current. */
  shapes: Set<InteriorEntry>;
}
const queryBatches = new WeakMap<CollisionState, CollisionQueryBatch>();

/** Reuse collider poses during synchronous queries of an unchanged world.
 * Each batch refreshes animated DTS colliders on first use; no poses or hit
 * results are retained across yields, animation updates, or later batches. */
export function withCollisionQueryBatch<T>(query: () => T): T {
  const state = collisionState();
  if (queryBatches.has(state)) return query();
  queryBatches.set(state, {
    colliders: new Map(),
    transforms: new Set(),
    shapes: new Set(),
  });
  try {
    return query();
  } finally {
    queryBatches.delete(state);
  }
}

export function getGeometryBVH(geometry: BufferGeometry): MeshBVH {
  const bvhCache = collisionState().bvhCache;
  let bvh = bvhCache.get(geometry);
  if (!bvh) {
    // indirect: true leaves the (render-shared) index buffer untouched,
    // which also preserves multi-material group ranges.
    bvh = new MeshBVH(geometry, { indirect: true });
    bvhCache.set(geometry, bvh);
  }
  return bvh;
}

/**
 * Register an interior's meshes for collision. Interiors are static;
 * matrixWorld is snapshotted at registration (caller must ensure world
 * matrices are up to date).
 */
export function registerInteriorCollider(id: string, meshes: Mesh[]): void {
  const colliders = buildMeshColliders(meshes);
  if (colliders.length > 0) {
    interiors().set(id, { colliders });
    interiorVersion++;
  }
}

let interiorVersion = 0;

/**
 * Bumped whenever an interior registers or unregisters, so a cached
 * query against the interiors (a shape's lighting probe) knows to re-run
 * even when one interior replaced another between two frames.
 */
export function interiorColliderVersion(): number {
  return interiorVersion;
}

/** Collision for a shape's meshes, or null when none can collide. */
function buildShapeEntry(meshes: Mesh[]): InteriorEntry | null {
  const colliders = buildMeshColliders(meshes);
  if (!colliders.length) return null;
  const root = dtsCollisionShape(meshes);
  if (root) return { colliders, shape: { root, sphere: new Sphere() } };
  const first = meshes[0];
  const pose =
    first instanceof ShapeCollisionMesh ? first.staticPose : undefined;
  if (
    pose &&
    meshes.every(
      (mesh) => mesh instanceof ShapeCollisionMesh && mesh.staticPose === pose,
    )
  ) {
    return { colliders, shape: { ...pose, worldBox: new Box3() } };
  }
  return { colliders };
}

/**
 * Whether an entry's colliders could reach a query box. A shape is
 * rejected whole by its bounds: posing every hull of every
 * far-off shape used to dominate the cost of a single camera ray.
 */
function entryReaches(entry: InteriorEntry, box: Box3): boolean {
  const shape = entry.shape;
  if (!shape) return true;
  const batch = queryBatches.get(collisionState());
  if (!batch?.shapes.has(entry)) {
    updateCollisionWorldMatrix(shape.root, batch?.transforms);
    if ("sphere" in shape) {
      if (!shape.root.boundingSphere(shape.sphere)) shape.sphere.makeEmpty();
    } else {
      shape.worldBox.copy(shape.localBox).applyMatrix4(shape.root.matrixWorld);
    }
    batch?.shapes.add(entry);
  }
  if ("worldBox" in shape) return box.intersectsBox(shape.worldBox);
  if (!shape.sphere.isEmpty() && !box.intersectsSphere(shape.sphere))
    return false;
  shape.root.catchUpPose?.();
  return true;
}

function buildMeshColliders(meshes: Mesh[]): MeshCollider[] {
  const colliders: MeshCollider[] = [];
  for (const mesh of meshes) {
    const geometry = mesh.geometry;
    if (!geometry?.attributes.position) continue;
    // Native DIF casts use the file's BSP. Only triangle consumers need a BVH.
    let bvh: MeshBVH | undefined;
    const matrixWorld = mesh.matrixWorld.clone();
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    const worldBox = geometry.boundingBox!.clone().applyMatrix4(matrixWorld);
    _scale.setFromMatrixScale(matrixWorld);
    const minScale = Math.min(_scale.x, _scale.y, _scale.z) || 1;
    colliders.push({
      mesh,
      worldToLocalRadius: 1 / minScale,
      get bvh() {
        return (bvh ??= getGeometryBVH(geometry));
      },
      set bvh(value: MeshBVH) {
        bvh = value;
      },
      matrixWorld,
      inverse: matrixWorld.clone().invert(),
      normalMatrix: new Matrix3().getNormalMatrix(matrixWorld),
      worldBox,
    });
  }
  return colliders;
}

/** Native collision objects follow their animated node, frame, and visibility.
 * Rendering's hidden detail groups and material state do not affect them. */
function syncMeshCollider(collider: MeshCollider): boolean {
  const mesh = collider.mesh;
  if (!(mesh instanceof ShapeCollisionMesh)) return true;
  const batch = queryBatches.get(collisionState());
  const cached = batch?.colliders.get(collider);
  if (cached !== undefined) return cached;
  const visible = mesh.updateForCollision(batch?.transforms);
  batch?.colliders.set(collider, visible);
  if (!visible) return false;
  const bvh = getGeometryBVH(mesh.geometry);
  if (collider.bvh !== bvh || !collider.matrixWorld.equals(mesh.matrixWorld)) {
    collider.bvh = bvh;
    collider.matrixWorld.copy(mesh.matrixWorld);
    collider.inverse.copy(mesh.matrixWorld).invert();
    collider.normalMatrix.getNormalMatrix(mesh.matrixWorld);
    collider.worldBox
      .copy(mesh.geometry.boundingBox!)
      .applyMatrix4(mesh.matrixWorld);
    _scale.setFromMatrixScale(mesh.matrixWorld);
    collider.worldToLocalRadius =
      1 / (Math.min(_scale.x, _scale.y, _scale.z) || 1);
  }
  return true;
}

export function unregisterInteriorCollider(id: string): void {
  if (interiors().delete(id)) interiorVersion++;
}

/** How many interiors are currently registered for collision — lets
 *  plan-time geometry work wait for the world to finish loading. */
export function interiorColliderCount(): number {
  return interiors().size;
}

/**
 * The union of every registered interior's world box, in Three space, or
 * null when no interior is registered. Used to bound work that only
 * matters near a building: the sun-occlusion pass of the terrain lightmap
 * bake, and the fitting of the shadow camera.
 */
export function interiorWorldBounds(out = new Box3()): Box3 | null {
  out.makeEmpty();
  for (const entry of interiors().values()) {
    for (const collider of entry.colliders) out.union(collider.worldBox);
  }
  return out.isEmpty() ? null : out;
}

const interiorBoundsCache = new WeakMap<
  CollisionState,
  { version: number; bounds: ReadonlyMap<string, Box3> }
>();

/** Individual static interior bounds for identifying visible map landmarks. */
export function interiorBoundsById(): ReadonlyMap<string, Box3> {
  const state = collisionState();
  const cached = interiorBoundsCache.get(state);
  if (cached?.version === interiorVersion) return cached.bounds;
  const bounds = new Map<string, Box3>();
  for (const [id, entry] of state.interiors) {
    const box = new Box3();
    for (const collider of entry.colliders) box.union(collider.worldBox);
    if (!box.isEmpty()) bounds.set(id, box);
  }
  interiorBoundsCache.set(state, { version: interiorVersion, bounds });
  return bounds;
}

/**
 * Register authored DTS collision/LOS meshes as camera occluders.
 * Only queries with `includeStatics` see them. Ordinary meshes retain
 * snapshot semantics; native meshes follow their DTS object's animation.
 */
export function registerStaticShapeCollider(id: string, meshes: Mesh[]): void {
  const entry = buildShapeEntry(meshes);
  if (entry) staticShapes().set(id, entry);
  else staticShapes().delete(id);
}

export function unregisterStaticShapeCollider(id: string): void {
  staticShapes().delete(id);
}

/**
 * Register a force field's oriented box (its object matrix + local box).
 * Fields only collide while closed; toggle with setForceFieldEnabled.
 */
export function registerForceFieldCollider(
  id: string,
  matrixWorld: Matrix4,
  localBox: Box3,
  enabled: boolean,
): void {
  forceFields().set(id, {
    matrixWorld: matrixWorld.clone(),
    inverse: matrixWorld.clone().invert(),
    normalMatrix: new Matrix3().getNormalMatrix(matrixWorld),
    box: localBox.clone(),
    worldBox: localBox.clone().applyMatrix4(matrixWorld),
    enabled,
  });
}

export function setForceFieldEnabled(id: string, enabled: boolean): void {
  const entry = forceFields().get(id);
  if (entry) entry.enabled = enabled;
}

export function unregisterForceFieldCollider(id: string): void {
  forceFields().delete(id);
}

/**
 * Registered collider counts, for diagnostics — a world with zero
 * interiors silently turns every occlusion test into a terrain-only one.
 */
export function getWorldColliderCounts(): {
  interiors: number;
  meshes: number;
  forceFields: number;
  staticShapes: number;
} {
  let meshes = 0;
  for (const entry of interiors().values()) meshes += entry.colliders.length;
  return {
    interiors: interiors().size,
    meshes,
    forceFields: forceFields().size,
    staticShapes: staticShapes().size,
  };
}

export interface ColliderDumpEntry {
  kind: "interior" | "static" | "forceField";
  id: string;
  /** Index of the mesh within its entry, so entries stay comparable
   *  when an interior contributes many meshes. */
  mesh: number;
  /** Three-space world matrix, column-major (three's native order). */
  matrixWorld: number[];
  worldBoxMin: [number, number, number];
  worldBoxMax: [number, number, number];
  enabled?: boolean;
}

/**
 * The centre of the asset standing at `torquePoint`, if one is.
 *
 * A base asset's position is its ORIGIN, which sits at its foot — so a
 * camera aimed there frames the ground the thing stands on and pushes
 * the asset itself out of the top of the picture. What a shot of an
 * object wants is the middle of the object.
 *
 * Returns the centre of the SMALLEST static collider box containing the
 * point, so a sensor standing beside a wall resolves to the sensor
 * rather than to the building.
 */
export function assetBoxCenter(torquePoint: Vec3, expand = 2): Vec3 | null {
  // three-space: (x, y, z) = (torqueY, torqueZ, torqueX).
  const px = torquePoint[1];
  const py = torquePoint[2];
  const pz = torquePoint[0];
  let best: Box3 | null = null;
  let bestVolume = Infinity;
  for (const entry of staticShapes().values()) {
    entry.colliders.forEach((collider) => {
      if (!syncMeshCollider(collider)) return;
      const b = collider.worldBox;
      if (
        px < b.min.x - expand ||
        px > b.max.x + expand ||
        py < b.min.y - expand ||
        py > b.max.y + expand ||
        pz < b.min.z - expand ||
        pz > b.max.z + expand
      ) {
        return;
      }
      const volume =
        (b.max.x - b.min.x) * (b.max.y - b.min.y) * (b.max.z - b.min.z);
      if (volume < bestVolume) {
        bestVolume = volume;
        best = b;
      }
    });
  }
  if (!best) return null;
  const box = best as Box3;
  return [
    (box.min.z + box.max.z) / 2,
    (box.min.x + box.max.x) / 2,
    (box.min.y + box.max.y) / 2,
  ];
}

/**
 * Every registered collider's placement, for comparing one build of
 * the world against another — browser vs. headless, or before/after a
 * change. Sorted by (kind, id, mesh) so two dumps diff line by line.
 *
 * This is the cheap, exact alternative to rendering both worlds and
 * eyeballing screenshots: a transposed or swizzled transform shows up
 * here as visibly different numbers, where a picture of it can look
 * entirely plausible.
 */
export function getColliderDump(): ColliderDumpEntry[] {
  const out: ColliderDumpEntry[] = [];
  const push = (
    kind: "interior" | "static",
    map: Map<string, InteriorEntry>,
  ) => {
    for (const [id, entry] of map) {
      entry.colliders.forEach((collider, mesh) => {
        if (!syncMeshCollider(collider)) return;
        out.push({
          kind,
          id,
          mesh,
          matrixWorld: [...collider.matrixWorld.elements],
          worldBoxMin: collider.worldBox.min.toArray() as [
            number,
            number,
            number,
          ],
          worldBoxMax: collider.worldBox.max.toArray() as [
            number,
            number,
            number,
          ],
        });
      });
    }
  };
  push("interior", interiors());
  push("static", staticShapes());
  for (const [id, entry] of forceFields()) {
    out.push({
      kind: "forceField",
      id,
      mesh: 0,
      matrixWorld: [...entry.matrixWorld.elements],
      worldBoxMin: entry.worldBox.min.toArray() as [number, number, number],
      worldBoxMax: entry.worldBox.max.toArray() as [number, number, number],
      enabled: entry.enabled,
    });
  }
  return out.sort(
    (a, b) =>
      a.kind.localeCompare(b.kind) ||
      a.id.localeCompare(b.id) ||
      a.mesh - b.mesh,
  );
}

/** Centre plus the four axis extremes of the probe sphere. */
const TERRAIN_PROBE_OFFSETS: [number, number][] = [
  [0, 0],
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

/**
 * Is this point in a ROOM under the terrain — a basement — rather than
 * in the ground?
 *
 * A room has a ceiling above and a floor below, each seen from its
 * front. "Interior geometry somewhere overhead" was the old test, and
 * it accepted the rock under a base's slab: 673 Raindance grid cells
 * sat up to 57 units under the terrain, inside the base's solid
 * footing, with the building duly overhead.
 */
export function inRoomUnderTerrain(p: Vec3): boolean {
  const roof = firstInteriorFace(p, [0, 0, 1], ROOF_PROBE_SEARCH, {
    includeStatics: true,
  });
  if (!roof?.front) return false;
  const floor = firstInteriorFace(p, [0, 0, -1], FLOOR_PROBE_SEARCH, {
    includeStatics: true,
  });
  return floor?.front === true;
}

/** How far up to look for a ceiling, and down for a floor. */
const ROOF_PROBE_SEARCH = 40;
const FLOOR_PROBE_SEARCH = 40;

const _localRay = new Ray();

/**
 * The nearest hit of a world-space ray on one collider, or null.
 *
 * The BVH lives in the mesh's own space, and a mesh's transform can
 * carry scale — interiors too, non-uniform on some maps — so a distance
 * read off the local ray is in local units. Measuring "the scale" off
 * the transformed direction was a no-op: Ray.applyMatrix4 renormalizes
 * it. The hit point is taken back to world space and the distance
 * measured there, which is exact for any transform. The normal is in
 * world space and unit length; the caller decides its facing.
 */
interface ColliderHit {
  startedSolid: boolean;
  /** World distance from the ray origin. */
  dist: number;
  faceIndex: number;
  /** Hit point in the collider mesh's local space (BVH scratch: copy it
   *  before the next cast). */
  localPoint: Vector3;
}

const _colliderHit: ColliderHit = {
  startedSolid: false,
  dist: 0,
  faceIndex: 0,
  localPoint: new Vector3(),
};
const _difHit: DIFRayHit = {
  t: 0,
  point: new Vector3(),
  normal: new Vector3(),
  surfaceIndex: -1,
  startedSolid: false,
};

function raycastCollider(
  collider: MeshCollider,
  worldRay: Ray,
  worldPoint: Vector3,
  worldNormal: Vector3,
  maxDist: number,
): ColliderHit | null {
  _colliderHit.startedSolid = false;
  if (collider.mesh instanceof DIFCollisionMesh) {
    _hullStart.copy(worldRay.origin).applyMatrix4(collider.inverse);
    _hullEnd
      .copy(worldRay.origin)
      .addScaledVector(worldRay.direction, maxDist)
      .applyMatrix4(collider.inverse);
    if (!collider.mesh.collision.castRay(_hullStart, _hullEnd, _difHit))
      return null;
    worldPoint.copy(_difHit.point).applyMatrix4(collider.matrixWorld);
    worldNormal
      .copy(_difHit.normal)
      .applyMatrix3(collider.normalMatrix)
      .normalize();
    _colliderHit.dist = _difHit.t * maxDist;
    _colliderHit.faceIndex = _difHit.surfaceIndex;
    _colliderHit.localPoint = _difHit.point;
    _colliderHit.startedSolid = _difHit.startedSolid;
    return _colliderHit;
  }
  if (maxDist === 0) return null;
  _localRay.copy(worldRay).applyMatrix4(collider.inverse);
  const isect = collider.bvh.raycastFirst(_localRay, DoubleSide);
  if (!isect) return null;
  worldPoint.copy(isect.point).applyMatrix4(collider.matrixWorld);
  worldNormal
    .copy(isect.face!.normal)
    .applyMatrix3(collider.normalMatrix)
    .normalize();
  _colliderHit.dist = worldPoint.distanceTo(worldRay.origin);
  _colliderHit.faceIndex = isect.faceIndex ?? 0;
  _colliderHit.localPoint = isect.point;
  return _colliderHit;
}

/**
 * Loads a Torque-space segment into the shared ray scratch (`_ray`,
 * `_segBox`, `_start`); the segment's length, or null when degenerate.
 */
function setupSegment(start: Vec3, end: Vec3): number | null {
  torqueVecToThree(start, _start);
  torqueVecToThree(end, _end);
  _dir.subVectors(_end, _start);
  const segLength = _dir.length();
  if (segLength > 0) _dir.divideScalar(segLength);
  _ray.origin.copy(_start);
  _ray.direction.copy(_dir);
  _segBox.makeEmpty();
  _segBox.expandByPoint(_start);
  _segBox.expandByPoint(_end);
  return segLength;
}

export interface InteriorRayHit {
  /** World distance from the ray origin. */
  dist: number;
  collider: MeshCollider;
  /** Authored surface index for a DIFCollisionMesh; triangle index otherwise.
   * -1 means solid was hit without an associated render surface. */
  faceIndex: number;
  /** Hit point in the collider mesh's local space. */
  localPoint: Vector3;
}

/**
 * The nearest interior along a Torque-space segment. Native DIF hits carry
 * the original surface index so lighting probes can evaluate lightmap texgen.
 */
export function castInteriorRay(start: Vec3, end: Vec3): InteriorRayHit | null {
  const segLength = setupSegment(start, end);
  if (segLength == null) return null;
  let best: InteriorRayHit | null = null;
  for (const entry of interiors().values()) {
    for (const collider of entry.colliders) {
      if (!collider.worldBox.intersectsBox(_segBox)) continue;
      const hit = raycastCollider(collider, _ray, _point, _normal, segLength);
      if (!hit || hit.dist > segLength || (best && hit.dist >= best.dist)) {
        continue;
      }
      best = {
        dist: hit.dist,
        collider,
        faceIndex: hit.faceIndex,
        localPoint: hit.localPoint.clone(),
      };
    }
  }
  return best;
}

const _faceOrigin = new Vector3();
const _faceDir = new Vector3();
const _faceRay = new Ray();
const _faceNormal = new Vector3();

/**
 * The nearest interior face along a ray, WITH its facing.
 *
 * `castWorldRay` turns every normal to face the ray, which is what a
 * bounce or a decal wants and exactly what an inside test cannot use.
 * Here `front` is whether the face's own front was towards the ray. A native
 * DIF solid start is represented as dist=0, front=false.
 */
export function firstInteriorFace(
  torqueOrigin: Vec3,
  torqueDir: Vec3,
  maxDist: number,
  options?: { includeStatics?: boolean },
): { dist: number; front: boolean } | null {
  torqueVecToThree(torqueOrigin, _faceOrigin);
  torqueVecToThree(torqueDir, _faceDir).normalize();
  _faceRay.origin.copy(_faceOrigin);
  _faceRay.direction.copy(_faceDir);
  _segBox.makeEmpty();
  _segBox.expandByPoint(_faceOrigin);
  _segBox.expandByPoint(
    _point.copy(_faceOrigin).addScaledVector(_faceDir, maxDist),
  );
  const groups = options?.includeStatics
    ? [interiors(), staticShapes()]
    : [interiors()];
  let best: { dist: number; front: boolean } | null = null;
  for (const group of groups) {
    for (const entry of group.values()) {
      if (!entryReaches(entry, _segBox)) continue;
      for (const collider of entry.colliders) {
        if (!syncMeshCollider(collider)) continue;
        if (!collider.worldBox.intersectsBox(_segBox)) continue;
        const hit = raycastCollider(
          collider,
          _faceRay,
          _point,
          _faceNormal,
          maxDist,
        );
        if (!hit) continue;
        const dist = hit.dist;
        if (dist > maxDist || (best && dist >= best.dist)) continue;
        best = {
          dist,
          front: !hit.startedSolid && _faceNormal.dot(_faceDir) < 0,
        };
      }
    }
  }
  return best;
}

/**
 * Is this point INSIDE solid interior geometry?
 *
 * Native DIFs use their BSP by default, or dedicated convex hulls for vehicle
 * queries. Procedural mesh colliders retain the backface probe.
 */
export function pointInsideInterior(
  torquePoint: Vec3,
  hullType: DIFHullType = "standard",
): boolean {
  torqueVecToThree(torquePoint, _insidePoint);
  let hasMeshColliders = false;
  for (const entry of interiors().values())
    for (const collider of entry.colliders) {
      if (!(collider.mesh instanceof DIFCollisionMesh)) {
        hasMeshColliders = true;
        continue;
      }
      if (!collider.worldBox.containsPoint(_insidePoint)) continue;
      _insideLocal.copy(_insidePoint).applyMatrix4(collider.inverse);
      if (collider.mesh.collision.containsPoint(_insideLocal, hullType))
        return true;
    }
  if (!hasMeshColliders) return false;
  const hit = firstInteriorFace(torquePoint, [0, 0, 1], INSIDE_PROBE_REACH);
  return hit != null && !hit.front;
}

/** How far the inside test looks for the face it is behind. */
const INSIDE_PROBE_REACH = 400;
const _insidePoint = new Vector3(),
  _insideLocal = new Vector3();

const _scale = new Vector3();
const _probeSphere = new Sphere();
const _probeCenter = new Vector3();
const _probeBox = new Box3();
const _terrainProbeTriangle = new Triangle();
const _terrainProbeVertices: number[] = [];
const _terrainProbeClosest = new Vector3();

function nearTerrainSurface(point: Vec3, radius: number): boolean {
  _terrainProbeVertices.length = 0;
  terrainTrianglesInBox(
    point[0] - radius,
    point[1] - radius,
    point[0] + radius,
    point[1] + radius,
    _terrainProbeVertices,
  );
  torqueVecToThree(point, _probeCenter);
  for (let i = 0; i < _terrainProbeVertices.length; i += 9) {
    _terrainProbeTriangle.a.fromArray(_terrainProbeVertices, i);
    _terrainProbeTriangle.b.fromArray(_terrainProbeVertices, i + 3);
    _terrainProbeTriangle.c.fromArray(_terrainProbeVertices, i + 6);
    _terrainProbeTriangle.closestPointToPoint(
      _probeCenter,
      _terrainProbeClosest,
    );
    if (_terrainProbeClosest.distanceToSquared(_probeCenter) < radius * radius)
      return true;
  }
  return false;
}

/**
 * Is there solid geometry within `radius` of a point?
 *
 * DIFs query authored hulls through spatial bins and measure world-space
 * polygon distances. Other meshes use BVH sphere intersection. Both detect
 * nearby geometry that a finite bundle of directional rays can miss.
 * `interiorHullType: "vehicle"` selects the engine's vehicle hulls, falling
 * back to ordinary hulls when absent. Ray/visibility queries still use the BSP.
 *
 * Takes a TORQUE-space point, like every other cast in this module.
 */
export function pointObstructed(
  torquePoint: Vec3,
  radius: number,
  options?: {
    includeStatics?: boolean;
    excludeStaticColliders?: string | readonly (string | undefined)[];
    includeForceFields?: boolean;
    interiorHullType?: DIFHullType;
    /** Camera clearance: test actual terrain triangles, including holes and
     * basements. Pair with a sightline ray to prevent crossing the surface. */
    terrainSurfaceOnly?: boolean;
  },
): boolean {
  // TERRAIN FIRST. The BVH only holds interiors and static shapes, so a
  // sphere query alone reports open air on a hillside — cross-checking
  // against 26-direction raycasts found 318 of 3000 points near a base
  // where the rays hit ground the sphere never looked for.
  //
  // By default, sample heights as a solid volume. At a hole, test the
  // nearby triangles instead so only the real rim can block the probe.
  const gz = torquePoint[2];
  let nearGround = false;
  if (
    options?.terrainSurfaceOnly ||
    terrainHoleAt(torquePoint[0], torquePoint[1])
  ) {
    if (nearTerrainSurface(torquePoint, radius)) return true;
  } else {
    for (const [ox, oy] of TERRAIN_PROBE_OFFSETS) {
      const h = terrainHeightAt(
        torquePoint[0] + ox * radius,
        torquePoint[1] + oy * radius,
      );
      if (h != null && gz - h < radius) {
        nearGround = true;
        break;
      }
    }
  }
  if (nearGround) {
    // Below the terrain SURFACE is not the same as inside solid rock.
    // Bases have basements: the generators on Damnation sit 6-7 units
    // UNDER intact terrain, reached by a ramp through an empty square
    // elsewhere, and treating the heightfield as a solid volume buried
    // every one of them — they were the only landmarks the camera
    // search could never place.
    //
    // A roof of INTERIOR geometry overhead is what tells the two apart:
    // in a basement there is a building above you, in rock there is
    // nothing but more rock (and terrain is not in the BVH, so a rock
    // point would otherwise read as open air).
    if (!inRoomUnderTerrain(torquePoint)) return true;
  }

  // INSIDE a solid is obstructed however far the nearest face is. The
  // sphere test below is proximity, and deeper than `radius` inside a
  // thick wall — or the footing under a base — it finds no triangle at
  // all and reads open air; 251 Raindance grid cells were free that way.
  if (pointInsideInterior(torquePoint, options?.interiorHullType)) return true;

  torqueVecToThree(torquePoint, _probeCenter);
  _probeBox.min.setScalar(-radius).add(_probeCenter);
  _probeBox.max.setScalar(radius).add(_probeCenter);
  const groups = options?.includeStatics
    ? [interiors(), staticShapes()]
    : [interiors()];
  const excluded = staticColliderExclusions(options?.excludeStaticColliders);
  for (const map of groups) {
    for (const entry of map.values()) {
      if (excluded?.includes(entry) || !entryReaches(entry, _probeBox))
        continue;
      for (const collider of entry.colliders) {
        if (!syncMeshCollider(collider)) continue;
        // Broadphase in world space before paying for a descent.
        if (
          _probeCenter.x + radius < collider.worldBox.min.x ||
          _probeCenter.x - radius > collider.worldBox.max.x ||
          _probeCenter.y + radius < collider.worldBox.min.y ||
          _probeCenter.y - radius > collider.worldBox.max.y ||
          _probeCenter.z + radius < collider.worldBox.min.z ||
          _probeCenter.z - radius > collider.worldBox.max.z
        ) {
          continue;
        }
        if (collider.mesh instanceof DIFCollisionMesh) {
          if (
            collider.mesh.collision.intersectsSphere(
              _probeCenter,
              radius,
              collider.matrixWorld,
              collider.inverse,
              options?.interiorHullType,
            )
          )
            return true;
          continue;
        }
        // The BVH lives in the mesh's own space.
        _probeSphere.center.copy(_probeCenter).applyMatrix4(collider.inverse);
        _probeSphere.radius = radius * collider.worldToLocalRadius;
        if (collider.mesh instanceof ShapeCollisionMesh) {
          const planes = getDTSHullPlanes(collider.mesh.geometry);
          if (
            planes.length &&
            planes.every(
              (plane) => plane.distanceToPoint(_probeSphere.center) <= 0,
            )
          )
            return true;
        }
        if (collider.bvh.intersectsSphere(_probeSphere)) return true;
      }
    }
  }
  if (options?.includeForceFields) {
    for (const field of forceFields().values()) {
      if (!field.enabled) continue;
      _probeSphere.center.copy(_probeCenter).applyMatrix4(field.inverse);
      field.box.clampPoint(_probeSphere.center, _probeSphere.center);
      _probeSphere.center.applyMatrix4(field.matrixWorld);
      // Measure in world space: force fields often have very uneven scales.
      if (
        _probeSphere.center.distanceToSquared(_probeCenter) <=
        radius * radius
      )
        return true;
    }
  }
  return false;
}

/** Test-only: clear all registered colliders. */
export function clearWorldColliders(): void {
  collisionState().failedAssets.clear();
  interiors().clear();
  interiorVersion++;
  staticShapes().clear();
  collisionState().playerShapes.clear();
  forceFields().clear();
}

const _start = new Vector3();
const _end = new Vector3();
const _dir = new Vector3();
const _ray = new Ray();
const _point = new Vector3();
const _normal = new Vector3();
const _segBox = new Box3();
const _hullStart = new Vector3();
const _hullEnd = new Vector3();

/**
 * Cast a segment (Torque space) against all registered static world
 * geometry plus the terrain. Returns the nearest hit or null.
 */
const _triBox = new Box3();
const _localBox = new Box3();
const _corner = new Vector3();
const _triA = new Vector3();
const _triB = new Vector3();
const _triC = new Vector3();
const _triNormal = new Vector3();

/**
 * Interior triangles whose bounds overlap the Three-world `box`,
 * appended to `out` as world positions (three vertices per triangle).
 * The receiver polygons a projected shadow is drawn onto (the engine's
 * Interior::buildPolyList over InteriorObjectType). Returns the number
 * of floats appended.
 */
export function interiorTrianglesInBox(
  box: Box3,
  out: number[],
  facing?: TriangleFacing,
): number {
  const start = out.length;
  appendMeshTriangles(interiors().values(), box, out, facing);
  return out.length - start;
}

function appendMeshTriangles(
  entries: Iterable<InteriorEntry>,
  box: Box3,
  out: number[],
  facing?: TriangleFacing,
  hullType?: DIFHullType,
): void {
  for (const entry of entries) {
    if (!entryReaches(entry, box)) continue;
    for (const collider of entry.colliders) {
      if (!syncMeshCollider(collider) || !collider.worldBox.intersectsBox(box))
        continue;
      _localBox.makeEmpty();
      for (let i = 0; i < 8; i++) {
        _corner.set(
          i & 1 ? box.max.x : box.min.x,
          i & 2 ? box.max.y : box.min.y,
          i & 4 ? box.max.z : box.min.z,
        );
        _localBox.expandByPoint(_corner.applyMatrix4(collider.inverse));
      }
      const matrix = collider.matrixWorld;
      if (hullType && collider.mesh instanceof DIFCollisionMesh) {
        collider.mesh.collision.visitHullTriangles(
          _localBox,
          (a, b, c) => {
            for (const v of [a, b, c]) {
              _corner.copy(v).applyMatrix4(matrix);
              out.push(_corner.x, _corner.y, _corner.z);
            }
            return false;
          },
          hullType,
        );
        continue;
      }
      if (!collider.mesh.geometry.getAttribute("position").count) continue;
      collider.bvh.shapecast({
        intersectsBounds: (bounds) =>
          bounds.intersectsBox(_localBox) ? INTERSECTED : NOT_INTERSECTED,
        intersectsTriangle: (tri) => {
          _triBox.makeEmpty();
          _triBox.expandByPoint(tri.a);
          _triBox.expandByPoint(tri.b);
          _triBox.expandByPoint(tri.c);
          if (!_triBox.intersectsBox(_localBox)) return false;
          _triA.copy(tri.a).applyMatrix4(matrix);
          _triB.copy(tri.b).applyMatrix4(matrix);
          _triC.copy(tri.c).applyMatrix4(matrix);
          if (facing) {
            // Interior surfaces wind toward the room they face.
            _triNormal
              .subVectors(_triB, _triA)
              .cross(_corner.subVectors(_triC, _triA))
              .normalize();
            if (_triNormal.dot(facing.dir) >= facing.threshold) return false;
          }
          out.push(_triA.x, _triA.y, _triA.z);
          out.push(_triB.x, _triB.y, _triB.z);
          out.push(_triC.x, _triC.y, _triC.z);
          return false;
        },
      });
    }
  }
}

/** Player::buildPolyList selects collision hulls, whereas camera rays use LOS. */
export function registerPlayerShapeCollider(id: string, meshes: Mesh[]): void {
  const entry = buildShapeEntry(meshes);
  if (entry) collisionState().playerShapes.set(id, entry);
}

export function unregisterPlayerShapeCollider(id: string): void {
  collisionState().playerShapes.delete(id);
}

export type ForceFieldBox = Pick<
  ForceFieldEntry,
  "matrixWorld" | "box" | "worldBox"
>;

export interface PlayerForceFields {
  boxes: ReadonlyMap<string, ForceFieldBox>;
  blocks(id: string): boolean;
}

function worldFieldEnabled(id: string): boolean {
  return forceFields().get(id)?.enabled === true;
}

export function playerTrianglesInBox(
  box: Box3,
  out: number[],
  playerFields?: PlayerForceFields,
  interiorHullType?: DIFHullType,
): void {
  appendMeshTriangles(
    interiors().values(),
    box,
    out,
    undefined,
    interiorHullType,
  );
  appendMeshTriangles(collisionState().playerShapes.values(), box, out);
  const blocks = playerFields?.blocks ?? worldFieldEnabled;
  for (const [id, field] of playerFields?.boxes ?? forceFields()) {
    if (!field.worldBox.intersectsBox(box) || !blocks(id)) continue;
    for (const [a, b, c] of BOX_TRIANGLES) {
      for (const i of [a, b, c]) {
        _corner.set(
          i & 1 ? field.box.max.x : field.box.min.x,
          i & 2 ? field.box.max.y : field.box.min.y,
          i & 4 ? field.box.max.z : field.box.min.z,
        );
        _corner.applyMatrix4(field.matrixWorld);
        out.push(_corner.x, _corner.y, _corner.z);
      }
    }
  }
}
const BOX_TRIANGLES = [
  [0, 4, 6],
  [0, 6, 2],
  [1, 3, 7],
  [1, 7, 5],
  [0, 1, 5],
  [0, 5, 4],
  [2, 6, 7],
  [2, 7, 3],
  [0, 2, 3],
  [0, 3, 1],
  [4, 5, 7],
  [4, 7, 6],
];

export function castWorldRay(
  start: Vec3,
  end: Vec3,
  options?: {
    includeStatics?: boolean;
    excludeStaticColliders?: string | readonly (string | undefined)[];
    includeTerrain?: boolean;
    includeInteriors?: boolean;
    includeForceFields?: boolean;
    excludeHit?: WorldRayHit;
  },
): WorldRayHit | null {
  const terrainHit =
    options?.includeTerrain === false ||
    options?.excludeHit?.source === "terrain"
      ? null
      : castTerrainRay(start, end);
  let best: WorldRayHit | null = terrainHit
    ? { ...terrainHit, source: "terrain" }
    : null;

  const segLength = setupSegment(start, end);
  if (segLength == null) return best;

  const meshGroups: [Map<string, InteriorEntry>, WorldRayHit["source"]][] =
    options?.includeStatics
      ? [
          [interiors(), "interior"],
          [staticShapes(), "static"],
        ]
      : [[interiors(), "interior"]];
  const excluded = staticColliderExclusions(options?.excludeStaticColliders);
  for (const [group, source] of meshGroups) {
    if (source === "interior" && options?.includeInteriors === false) continue;
    for (const [id, entry] of group) {
      if (
        options?.excludeHit?.source === source &&
        options.excludeHit.colliderId === id
      )
        continue;
      if (excluded?.includes(entry) || !entryReaches(entry, _segBox)) continue;
      for (const collider of entry.colliders) {
        if (!syncMeshCollider(collider)) continue;
        if (!collider.worldBox.intersectsBox(_segBox)) continue;
        let t: number;
        if (collider.mesh instanceof ShapeCollisionMesh) {
          _hullStart.copy(_start).applyMatrix4(collider.inverse);
          _hullEnd.copy(_end).applyMatrix4(collider.inverse);
          const entry = castDTSHullRay(
            getDTSHullPlanes(collider.mesh.geometry),
            _hullStart,
            _hullEnd,
            _normal,
          );
          if (entry === null) continue;
          t = entry;
          _point.lerpVectors(_start, _end, t);
          _normal.applyMatrix3(collider.normalMatrix).normalize();
        } else {
          const hit = raycastCollider(
            collider,
            _ray,
            _point,
            _normal,
            segLength,
          );
          if (!hit) continue;
          t = segLength === 0 ? 0 : hit.dist / segLength;
        }
        if (t > 1 || (best && t >= best.t)) continue;
        if (_normal.dot(_dir) > 0) _normal.negate();
        best = {
          t,
          point: threeToTorque(_point),
          normal: threeToTorque(_normal),
          source,
          colliderId: id,
        };
      }
    }
  }

  for (const [id, entry] of forceFields()) {
    if (segLength === 0 || options?.includeForceFields === false) break;
    if (
      options?.excludeHit?.source === "forcefield" &&
      options.excludeHit.colliderId === id
    )
      continue;
    if (!entry.enabled) continue;
    if (!entry.worldBox.intersectsBox(_segBox)) continue;
    _localRay.copy(_ray).applyMatrix4(entry.inverse);
    const hitPoint = _localRay.intersectBox(entry.box, _point);
    if (!hitPoint) continue;
    // Derive the box face normal from the local hit point, then measure
    // the distance in WORLD space (see raycastCollider for why).
    boxFaceNormal(entry.box, _point, _normal);
    _point.applyMatrix4(entry.matrixWorld);
    const worldDist = _point.distanceTo(_start);
    const t = worldDist / segLength;
    if (t > 1 || (best && t >= best.t)) continue;
    _normal.applyMatrix3(entry.normalMatrix);
    if (_normal.dot(_dir) > 0) _normal.negate();
    _normal.normalize();
    best = {
      t,
      point: threeToTorque(_point),
      normal: threeToTorque(_normal),
      source: "forcefield",
      colliderId: id,
    };
  }

  return best;
}

function staticColliderExclusions(
  ids: string | readonly (string | undefined)[] | undefined,
) {
  if (ids === undefined) return undefined;
  const statics = staticShapes();
  return typeof ids === "string"
    ? [statics.get(ids)]
    : ids.map((id) => (id === undefined ? undefined : statics.get(id)));
}

/** Face normal of an axis-aligned box at a surface point (local space). */
function boxFaceNormal(box: Box3, p: Vector3, out: Vector3): void {
  let bestDist = Math.abs(p.x - box.min.x);
  out.set(-1, 0, 0);
  let dist = Math.abs(p.x - box.max.x);
  if (dist < bestDist) {
    bestDist = dist;
    out.set(1, 0, 0);
  }
  dist = Math.abs(p.y - box.min.y);
  if (dist < bestDist) {
    bestDist = dist;
    out.set(0, -1, 0);
  }
  dist = Math.abs(p.y - box.max.y);
  if (dist < bestDist) {
    bestDist = dist;
    out.set(0, 1, 0);
  }
  dist = Math.abs(p.z - box.min.z);
  if (dist < bestDist) {
    bestDist = dist;
    out.set(0, 0, -1);
  }
  dist = Math.abs(p.z - box.max.z);
  if (dist < bestDist) {
    out.set(0, 0, 1);
  }
}
