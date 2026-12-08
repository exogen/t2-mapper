import {
  DataTexture,
  FloatType,
  FramebufferTexture,
  LinearFilter,
  Matrix4,
  Quaternion,
  RGBAFormat,
  Vector2,
  Vector3,
  type Mesh,
  type ShaderMaterial,
} from "three";
import { collisionState } from "../collision/collisionContext";
import type { TerrainCollisionData } from "../collision/terrainCollision";
import { TERRAIN_SIZE, terrainHeightToWorld } from "../terrain";
import type { GameEngine } from "../engine/gameEngine";

function bankHeights(terrain: TerrainCollisionData) {
  // One nearest fetch recovers either terrain triangle. Linear filtering of
  // corner heights would round off the bed and the edges of terrain holes.
  const { heightMap, holes } = terrain;
  const data = new Float32Array(TERRAIN_SIZE * TERRAIN_SIZE * 4);
  for (let row = 0; row < TERRAIN_SIZE; row++) {
    const nextRow = ((row + 1) % TERRAIN_SIZE) * TERRAIN_SIZE;
    for (let col = 0; col < TERRAIN_SIZE; col++) {
      const i = row * TERRAIN_SIZE + col;
      if (holes?.[i]) {
        data[4 * i] = -1024;
        continue;
      }
      const nextCol = (col + 1) % TERRAIN_SIZE;
      const a = heightMap[i],
        b = heightMap[row * TERRAIN_SIZE + nextCol];
      const c = heightMap[nextRow + col],
        d = heightMap[nextRow + nextCol];
      data[4 * i] = terrainHeightToWorld(a);
      data[4 * i + 1] = terrainHeightToWorld(b - a);
      data[4 * i + 2] = terrainHeightToWorld(c - a);
      data[4 * i + 3] = terrainHeightToWorld(a + d - b - c);
    }
  }
  const texture = new DataTexture(
    data,
    TERRAIN_SIZE,
    TERRAIN_SIZE,
    RGBAFormat,
    FloatType,
  );
  texture.needsUpdate = true;
  return texture;
}

function createCapture() {
  return {
    surfaces: new Set<() => boolean>(),
    readyFrame: -1,
    frame: -1,
    time: -Infinity,
    terrain: null as TerrainCollisionData | null,
    heights: null as DataTexture | null,
    color: null as FramebufferTexture | null,
    eye: new Vector3(),
    rotation: new Quaternion(),
    currentEye: new Vector3(),
    currentRotation: new Quaternion(),
    scale: new Vector3(),
    projection: new Matrix4(),
    viewProjection: new Matrix4(),
    size: new Vector2(),
  };
}
type WaterHost = Pick<GameEngine, "frame">;
const captures = new WeakMap<WaterHost, ReturnType<typeof createCapture>>();

/** Copy the already visible opaque world before the first river surface.
 * Pools on the same canvas share one capture and one repeating height tile. */
export function bindRiverWater(
  engine: WaterHost,
  mesh: Mesh,
  material: ShaderMaterial,
  nearSurface: () => boolean,
) {
  const capture = captures.get(engine) ?? createCapture();
  captures.set(engine, capture);
  const previous = mesh.onBeforeRender;
  const order = mesh.renderOrder;
  mesh.renderOrder = -2;
  material.defines.WATER_RIVER = 1;
  material.needsUpdate = true;
  const u = material.uniforms;
  const needsReflection = () =>
    mesh.visible && nearSurface() && u.uEnvMapIntensity.value > 0;
  capture.surfaces.add(needsReflection);
  u.uRiverProjection = { value: capture.viewProjection };
  u.uBankHeights = { value: null };
  u.uTerrainSpan = { value: 0 };
  u.uRiverScene = { value: null };
  u.uRiverSceneReady = { value: false };
  mesh.onBeforeRender = function (...args) {
    previous.apply(this, args);
    const [renderer, , camera] = args;
    const frame = engine.frame;
    u.uRiverSceneReady.value = false;
    if (!frame) return;
    const terrain = collisionState().terrain;
    if (terrain !== capture.terrain) {
      capture.heights?.dispose();
      capture.terrain = terrain;
      capture.heights = terrain ? bankHeights(terrain) : null;
      capture.time = -Infinity;
    }
    u.uBankHeights.value = capture.heights;
    u.uTerrainSpan.value = terrain ? terrain.squareSize * TERRAIN_SIZE : 0;
    if (
      !terrain ||
      renderer.getRenderTarget() ||
      !("isPerspectiveCamera" in camera)
    )
      return;
    if (capture.frame !== frame.frame) {
      capture.frame = frame.frame;
      // Capture before ANY of the rivers draws, even if the first block in
      // transparent sort order is submerged or out of reflection range.
      let needed = false;
      for (const eligible of capture.surfaces) {
        if (eligible()) {
          needed = true;
          break;
        }
      }
      if (!needed) return;
      renderer.getDrawingBufferSize(capture.size);
      const { x: width, y: height } = capture.size;
      if (!width || !height) return;
      if (
        capture.color?.image.width !== width ||
        capture.color.image.height !== height
      ) {
        capture.color?.dispose();
        capture.color = new FramebufferTexture(width, height);
        capture.color.minFilter = capture.color.magFilter = LinearFilter;
        capture.time = -Infinity;
      }
      // Reproject last capture between updates. Large cuts and zoom changes
      // refresh immediately; the ripples and Fresnel still update every frame.
      camera.matrixWorld.decompose(
        capture.currentEye,
        capture.currentRotation,
        capture.scale,
      );
      if (
        frame.elapsed - capture.time >= 1 / 20 ||
        frame.elapsed < capture.time ||
        capture.currentEye.distanceToSquared(capture.eye) > 9 ||
        Math.abs(capture.currentRotation.dot(capture.rotation)) < 0.995 ||
        !camera.projectionMatrix.equals(capture.projection)
      ) {
        renderer.copyFramebufferToTexture(capture.color);
        capture.viewProjection.multiplyMatrices(
          camera.projectionMatrix,
          camera.matrixWorldInverse,
        );
        capture.projection.copy(camera.projectionMatrix);
        capture.eye.copy(capture.currentEye);
        capture.rotation.copy(capture.currentRotation);
        capture.time = frame.elapsed;
      }
      capture.readyFrame = frame.frame;
    }
    u.uRiverScene.value = capture.color;
    u.uRiverSceneReady.value =
      capture.readyFrame === frame.frame && needsReflection();
  };
  return () => {
    delete material.defines.WATER_RIVER;
    material.needsUpdate = true;
    mesh.onBeforeRender = previous;
    mesh.renderOrder = order;
    u.uRiverScene.value = u.uBankHeights.value = null;
    u.uRiverSceneReady.value = false;
    capture.surfaces.delete(needsReflection);
    if (capture.surfaces.size === 0) {
      capture.heights?.dispose();
      capture.color?.dispose();
      captures.delete(engine);
    }
  };
}
