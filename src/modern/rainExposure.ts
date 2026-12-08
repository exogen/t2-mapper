import {
  Box3,
  BufferGeometry,
  Color,
  DepthTexture,
  DoubleSide,
  DynamicDrawUsage,
  Float32BufferAttribute,
  InstancedBufferGeometry,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshDepthMaterial,
  NearestFilter,
  OrthographicCamera,
  PlaneGeometry,
  RGBDepthPacking,
  Scene,
  SkinnedMesh,
  Sphere,
  UnsignedShortType,
  Vector2,
  Vector3,
  Vector4,
  WebGLRenderTarget,
  type Material,
  type Object3D,
  type WebGLRenderer,
} from "three";
import { collisionState } from "../collision/collisionContext";
import { terrainTrianglesInBox } from "../collision/terrainCollision";
import {
  isWaterType,
  WATER_REPEAT,
  WATER_WAVE_SCALE,
} from "../collision/waterLevel";
import { DTSShape } from "../dts/dtsModel";
import { gameEntityStore, isStreamingSource } from "../state/gameEntityStore";
import type { GameEntity } from "../state/gameEntityTypes";
import { TERRAIN_SIZE } from "../terrain";
import { transparentTexture } from "../textureUtils";
import { MAX_MODERN_RAIN_RADIUS } from "../weather/data";
import { waterInfoFor } from "../world/placement";
import type { FrameContext } from "../engine/frameScheduler";

import type { RainExposureUniforms } from "./rainSurfaceShader";

const SNAP = 16;
// The eye can be half a snap away from the capture centre on either axis.
export const RAIN_EXPOSURE_SIZE = 2 * MAX_MODERN_RAIN_RADIUS + SNAP;
const TEXTURE_SIZE = RAIN_EXPOSURE_SIZE * 4; // Four shelter samples per metre.
const REFRESH_INTERVAL = 0.8;

function depthMaterial(alpha: number) {
  const material = new MeshDepthMaterial({
    side: DoubleSide,
    depthPacking: RGBDepthPacking,
  });
  if (alpha < 1) {
    material.onBeforeCompile = (shader) => {
      shader.fragmentShader = shader.fragmentShader.replace(
        "vec4( packDepthToRGB( fragCoordZ ), 1.0 )",
        `vec4( packDepthToRGB( fragCoordZ ), ${alpha} )`,
      );
    };
    material.customProgramCacheKey = () => `rain-exposure-${alpha}`;
  }
  return material;
}

function isStaticReceiver(entity: GameEntity): boolean {
  return (
    entity.renderType === "InteriorInstance" ||
    (entity.renderType === "Shape" &&
      (entity.shapeType === "TSStatic" ||
        entity.shapeType === "StaticShape" ||
        entity.className === "TSStatic" ||
        entity.className === "StaticShape"))
  );
}

function receivesRain(object: Object3D): boolean {
  // A DTS culled by the view can still shelter nearby surfaces.
  return object.visible || (object as { culled?: boolean }).culled === true;
}

/** The first visible surface along a downward rain ray. Geometry is drawn
 * into a local GPU buffer, without changing main materials or reading pixels
 * back to the CPU. A moving camera snaps the footprint to a world-space grid. */
export function createRainExposure(entityRoot: Object3D) {
  const target = new WebGLRenderTarget(TEXTURE_SIZE, TEXTURE_SIZE, {
    minFilter: NearestFilter,
    magFilter: NearestFilter,
    generateMipmaps: false,
    // Only surface ordering uses this attachment (under 9 mm per depth step).
    // The sampled surface height and water data are packed in the color texture.
    depthTexture: new DepthTexture(
      TEXTURE_SIZE,
      TEXTURE_SIZE,
      UnsignedShortType,
    ),
  });
  target.texture.name = "Rain exposure height";
  const uniforms: RainExposureUniforms = {
    rainExposureMap: { value: transparentTexture },
    rainExposureBounds: { value: new Vector4() },
    rainExposureVertical: { value: new Vector2() },
    rainExposureEnabled: { value: 0 },
  };
  const depthScene = new Scene();
  const halfSpan = RAIN_EXPOSURE_SIZE / 2;
  const camera = new OrthographicCamera(
    -halfSpan,
    halfSpan,
    halfSpan,
    -halfSpan,
  );
  camera.up.set(0, 0, -1);
  const solid = depthMaterial(0.5);
  const waterDepths = new Map<number, MeshDepthMaterial>();
  const hidden = depthMaterial(0.5);
  hidden.visible = false;
  const masked = new Map<Material, MeshDepthMaterial>();
  const batches = new Map<
    MeshDepthMaterial,
    Map<BufferGeometry, InstancedMesh>
  >();
  const terrainGeometry = new BufferGeometry();
  const terrainMesh = new Mesh(terrainGeometry, solid);
  terrainMesh.frustumCulled = false;
  const plane = new PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
  const usedMasks = new Set<Material>();
  const eye = new Vector3();
  const clearColor = new Color();
  const bounds = new Box3();
  const objectBounds = new Box3();
  const shapeBounds = new Sphere();
  const instance = new Matrix4();
  const worldMatrix = new Matrix4();
  const terrainVertices: number[] = [];
  let terrainCenterX = NaN;
  let terrainCenterZ = NaN;
  let previousRenderer: WebGLRenderer | undefined;
  let previousTerrain: ReturnType<typeof collisionState>["terrain"];
  let previousX = NaN,
    previousY = NaN,
    previousZ = NaN;
  let sceneRevision = -1;
  let refreshAt = -Infinity;
  let dirty = true;

  function receiverMaterial(source: Material) {
    const candidate = source as MeshDepthMaterial;
    if (
      !source.visible ||
      source.transparent ||
      !source.depthWrite ||
      candidate.wireframe
    )
      return hidden;
    if (!source.alphaTest) return solid;
    if (source.opacity < source.alphaTest) return hidden;
    const map = candidate.map;
    const alphaMap = candidate.alphaMap;
    if (!map && !alphaMap) return solid;
    // RGB depth packing starts fragment alpha at 1. Account for the visible
    // material's opacity in the cutoff applied to its texture samples.
    const alphaTest = source.alphaTest / source.opacity;
    let material = masked.get(source);
    if (!material || material.map !== map || material.alphaMap !== alphaMap) {
      material?.dispose();
      material = depthMaterial(0.5);
      material.map = map;
      material.alphaMap = alphaMap;
      masked.set(source, material);
    }
    material.alphaTest = alphaTest;
    usedMasks.add(source);
    return material;
  }

  function receiverMaterials(
    geometry: BufferGeometry,
    source: Material | Material[],
  ) {
    if (!Array.isArray(source)) return receiverMaterial(source);
    const materials = source.map(receiverMaterial);
    if (materials.every((material) => material === hidden)) return hidden;
    // Painted walls can have a dozen materials but write identical depth.
    // Only combine groups that draw the entire triangle list consecutively.
    const firstIndex = geometry.groups[0]?.materialIndex;
    if (firstIndex === undefined) return materials;
    const first = materials[firstIndex];
    if (!first || geometry.drawRange.start % 3 !== 0) return materials;
    let end = 0;
    for (const group of geometry.groups) {
      if (
        group.materialIndex === undefined ||
        materials[group.materialIndex] !== first ||
        group.start !== end ||
        group.count % 3 !== 0
      )
        return materials;
      end += group.count;
    }
    const count = geometry.index?.count ?? geometry.attributes.position?.count;
    return end === count ? first : materials;
  }

  // Reuse the matrix buffers between captures. Only transforms that passed
  // the footprint test enter a batch; grouped meshes keep their draw ranges.
  function batchReceiver(
    geometry: BufferGeometry,
    material: MeshDepthMaterial,
    matrix: Matrix4,
  ) {
    let meshes = batches.get(material);
    if (!meshes) {
      meshes = new Map();
      batches.set(material, meshes);
    }
    let mesh = meshes.get(geometry);
    if (!mesh || mesh.count === mesh.instanceMatrix.count) {
      const count = mesh?.count ?? 0;
      const next = new InstancedMesh(
        geometry,
        material,
        Math.max(1, count * 2),
      );
      next.instanceMatrix.setUsage(DynamicDrawUsage);
      next.count = count;
      next.frustumCulled = false;
      if (mesh) {
        next.instanceMatrix.array.set(mesh.instanceMatrix.array);
        mesh.dispose();
      }
      meshes.set(geometry, next);
      mesh = next;
    }
    mesh.setMatrixAt(mesh.count++, matrix);
  }

  function addReceiver(object: Object3D, staticDts: boolean) {
    if (!receivesRain(object)) {
      // Leave skipped descendants dirty for the next visible render or LOD.
      object.matrixWorldNeedsUpdate = true;
      return;
    }
    object.updateWorldMatrix(false, false, true);
    // TSStatic uses the same padded model envelope as the visible renderer.
    // Reject distant trees before visiting their bones, LODs and leaves.
    if (
      staticDts &&
      object instanceof DTSShape &&
      object.boundingSphere(shapeBounds) &&
      !bounds.intersectsSphere(shapeBounds)
    ) {
      object.matrixWorldNeedsUpdate = true;
      return;
    }
    if (object instanceof Mesh && !(object instanceof SkinnedMesh)) {
      const { geometry, material } = object;
      if (!geometry.boundingBox) geometry.computeBoundingBox();
      const box = geometry.boundingBox!;
      let depth: MeshDepthMaterial | MeshDepthMaterial[] | undefined;
      const add = (matrix: Matrix4) => {
        if (!objectBounds.copy(box).applyMatrix4(matrix).intersectsBox(bounds))
          return;
        depth ??= receiverMaterials(geometry, material);
        if (depth === hidden) return;
        // Keep grouped meshes on their original transform and frustum path.
        if (
          !Array.isArray(material) &&
          !Array.isArray(depth) &&
          !(geometry instanceof InstancedBufferGeometry) &&
          !geometry.morphAttributes.position?.length
        ) {
          batchReceiver(geometry, depth, matrix);
          return;
        }
        const proxy = new Mesh(geometry, depth);
        proxy.matrixAutoUpdate = false;
        proxy.matrix.copy(matrix);
        proxy.matrixWorldNeedsUpdate = true;
        depthScene.add(proxy);
      };
      if (object instanceof InstancedMesh) {
        for (let i = 0; i < object.count; i++) {
          object.getMatrixAt(i, instance);
          add(worldMatrix.multiplyMatrices(object.matrixWorld, instance));
        }
      } else add(object.matrixWorld);
    }
    for (const child of object.children) addReceiver(child, staticDts);
  }

  function addWater(entity: Extract<GameEntity, { renderType: "WaterBlock" }>) {
    if (entity.waterData.surfaceOpacity === 0) return;
    const body = waterInfoFor(entity.waterData);
    if (
      !isWaterType(body.liquidType) ||
      body.surfaceZ < bounds.min.y ||
      body.surfaceZ > bounds.max.y
    )
      return;
    const amplitude = body.waveMagnitude * WATER_WAVE_SCALE;
    const code = Math.max(
      2,
      Math.min(
        254,
        Math.round(128 + (127 * amplitude) / (1 + Math.abs(amplitude))),
      ),
    );
    let water = waterDepths.get(code);
    if (!water) {
      water = depthMaterial(1);
      water.onBeforeCompile = (shader) => {
        shader.uniforms.rainWaveCode = { value: code / 255 };
        shader.fragmentShader =
          "uniform float rainWaveCode;\n" +
          shader.fragmentShader.replace(
            "vec4( packDepthToRGB( fragCoordZ ), 1.0 )",
            "vec4( packDepthToRGB( fragCoordZ ).rg, rainWaveCode, 1.0 )",
          );
      };
      water.customProgramCacheKey = () => "rain-depth-water-wave";
      waterDepths.set(code, water);
    }
    const minX = body.minY - WATER_REPEAT / 2;
    const minZ = body.minX - WATER_REPEAT / 2;
    const firstX = Math.ceil((bounds.min.x - minX - body.sizeY) / WATER_REPEAT);
    const firstZ = Math.ceil((bounds.min.z - minZ - body.sizeX) / WATER_REPEAT);
    const lastX = Math.floor((bounds.max.x - minX) / WATER_REPEAT);
    const lastZ = Math.floor((bounds.max.z - minZ) / WATER_REPEAT);
    for (let x = firstX; x <= lastX; x++) {
      for (let z = firstZ; z <= lastZ; z++) {
        const proxy = new Mesh(plane, water);
        proxy.scale.set(body.sizeY, 1, body.sizeX);
        proxy.position.set(
          minX + body.sizeY / 2 + x * WATER_REPEAT,
          body.surfaceZ,
          minZ + body.sizeX / 2 + z * WATER_REPEAT,
        );
        depthScene.add(proxy);
      }
    }
  }

  function update(frame: FrameContext) {
    const { renderer, camera: view } = frame;
    if (renderer.xr.isPresenting || renderer.getContext().isContextLost()) {
      uniforms.rainExposureEnabled.value = 0;
      dirty = true;
      return;
    }
    view.getWorldPosition(eye);
    const x = Math.round(eye.x / SNAP) * SNAP;
    const z = Math.round(eye.z / SNAP) * SNAP;
    const y = Math.round(eye.y / 128) * 128;
    const terrain = collisionState().terrain;
    const state = gameEntityStore.getState();
    const moved = x !== previousX || y !== previousY || z !== previousZ;
    const terrainChanged = terrain !== previousTerrain;
    if (
      !dirty &&
      !moved &&
      !terrainChanged &&
      previousRenderer === renderer &&
      sceneRevision === state.sceneRevision &&
      frame.elapsed < refreshAt
    )
      return;

    bounds.min.set(x - halfSpan, y - 192, z - halfSpan);
    bounds.max.set(x + halfSpan, y + 384, z + halfSpan);
    const height = bounds.max.y - bounds.min.y;
    camera.position.set(x, bounds.max.y + 1, z);
    camera.near = 1;
    camera.far = height + 1;
    camera.lookAt(x, y, z);
    camera.updateProjectionMatrix();

    // Keep two capture steps of ground around the footprint. The capture
    // camera clips the excess while it moves across the same triangles.
    // Dense tiles already smaller than the capture need no extra geometry.
    const terrainMargin =
      terrain && terrain.squareSize * TERRAIN_SIZE > RAIN_EXPOSURE_SIZE
        ? 2 * SNAP
        : 0;
    if (
      dirty ||
      terrainChanged ||
      Math.abs(x - terrainCenterX) > terrainMargin ||
      Math.abs(z - terrainCenterZ) > terrainMargin
    ) {
      terrainCenterX = x;
      terrainCenterZ = z;
      terrainVertices.length = 0;
      terrainTrianglesInBox(
        bounds.min.z - terrainMargin,
        bounds.min.x - terrainMargin,
        bounds.max.z + terrainMargin,
        bounds.max.x + terrainMargin,
        terrainVertices,
        undefined,
        undefined,
        "rendered",
      );
      const count = terrainVertices.length / 3;
      let position = terrainGeometry.getAttribute("position");
      if (!position || position.count < count) {
        terrainGeometry.dispose();
        position = new Float32BufferAttribute(terrainVertices, 3);
        terrainGeometry.setAttribute("position", position);
      } else {
        (position.array as Float32Array).set(terrainVertices);
        position.needsUpdate = true;
      }
      terrainGeometry.setDrawRange(0, count);
    }
    if (terrainVertices.length) depthScene.add(terrainMesh);

    for (const meshes of batches.values())
      for (const mesh of meshes.values()) mesh.count = 0;
    const entities = isStreamingSource(state.dataSource)
      ? state.streamEntities
      : state.missionEntities;
    entityRoot.updateWorldMatrix(true, false);
    for (const root of entityRoot.children) {
      const entity = entities.get(root.name);
      if (!entity || !receivesRain(root)) continue;
      if (entity.renderType === "WaterBlock") addWater(entity);
      else if (isStaticReceiver(entity)) {
        const staticDts =
          entity.renderType === "Shape" &&
          (entity.shapeType === "TSStatic" || entity.className === "TSStatic");
        addReceiver(root, staticDts);
      }
    }
    for (const [material, meshes] of batches) {
      for (const [geometry, mesh] of meshes) {
        if (mesh.count) {
          mesh.instanceMatrix.addUpdateRange(0, mesh.count * 16);
          mesh.instanceMatrix.needsUpdate = true;
          depthScene.add(mesh);
        } else {
          mesh.dispose();
          meshes.delete(geometry);
        }
      }
      if (!meshes.size) batches.delete(material);
    }
    for (const [source, material] of masked) {
      if (usedMasks.has(source)) continue;
      masked.delete(source);
      material.dispose();
    }
    usedMasks.clear();

    const oldTarget = renderer.getRenderTarget();
    const oldFace = renderer.getActiveCubeFace();
    const oldMip = renderer.getActiveMipmapLevel();
    renderer.getClearColor(clearColor);
    const oldAlpha = renderer.getClearAlpha();
    const oldAutoClear = renderer.autoClear;
    const shadows = renderer.shadowMap;
    const oldShadowUpdate = shadows.autoUpdate;
    const oldShadowDirty = shadows.needsUpdate;
    try {
      renderer.setRenderTarget(target);
      renderer.setClearColor(0, 0);
      renderer.autoClear = false;
      shadows.autoUpdate = false;
      shadows.needsUpdate = false;
      renderer.clear(true, true, false);
      renderer.render(depthScene, camera);
    } finally {
      renderer.setRenderTarget(oldTarget, oldFace, oldMip);
      renderer.setClearColor(clearColor, oldAlpha);
      renderer.autoClear = oldAutoClear;
      shadows.autoUpdate = oldShadowUpdate;
      shadows.needsUpdate = oldShadowDirty;
      depthScene.clear();
    }

    uniforms.rainExposureMap.value = target.texture;
    uniforms.rainExposureBounds.value.set(
      bounds.min.x,
      bounds.min.z,
      1 / RAIN_EXPOSURE_SIZE,
      1 / RAIN_EXPOSURE_SIZE,
    );
    uniforms.rainExposureVertical.value.set(bounds.min.y, height);
    uniforms.rainExposureEnabled.value = 1;
    previousRenderer = renderer;
    previousTerrain = terrain;
    previousX = x;
    previousY = y;
    previousZ = z;
    sceneRevision = state.sceneRevision;
    refreshAt = frame.elapsed + REFRESH_INTERVAL;
    dirty = false;
  }

  return {
    uniforms,
    update,
    invalidate() {
      dirty = true;
      uniforms.rainExposureEnabled.value = 0;
    },
    dispose() {
      uniforms.rainExposureEnabled.value = 0;
      uniforms.rainExposureMap.value = transparentTexture;
      target.dispose();
      for (const meshes of batches.values())
        for (const mesh of meshes.values()) mesh.dispose();
      batches.clear();
      solid.dispose();
      for (const material of waterDepths.values()) material.dispose();
      hidden.dispose();
      for (const material of masked.values()) material.dispose();
      masked.clear();
      terrainGeometry.dispose();
      plane.dispose();
    },
  };
}
