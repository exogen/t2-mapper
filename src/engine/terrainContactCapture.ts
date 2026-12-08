import {
  AmbientLight,
  Color,
  DirectionalLight,
  HemisphereLight,
  Matrix4,
  Mesh,
  OrthographicCamera,
  Scene,
  SRGBColorSpace,
  WebGLRenderTarget,
  type BufferGeometry,
  type Material,
  type Vector4,
} from "three";
import { SunLight } from "three/addons/lights/SunLight.js";
import { insertAfterChunk } from "../shaderUtils";
import type { FrameContext } from "./frameScheduler";
import type { GameEngine } from "./gameEngine";

/** RGBA8 sRGB color and coverage, with rows from min Z to max Z. */
export type TerrainContactCapture = (
  frame: FrameContext,
  bounds: Vector4,
  width: number,
  height: number,
) => Promise<Uint8Array | undefined> | undefined;

export interface TerrainContactAppearance {
  capture: TerrainContactCapture;
  revision: () => string;
}

export const terrainContactCaptures = new WeakMap<
  GameEngine,
  TerrainContactAppearance
>();

/** Capture the visible terrain in the patch, including lighting and holes. */
export function createTerrainContactCapture(
  terrain: Mesh<BufferGeometry>,
  minHeight: number,
  maxHeight: number,
  repeat?: { size: number; material: Material },
): TerrainContactCapture {
  const scene = new Scene();
  const proxy = new Mesh(terrain.geometry, terrain.material);
  proxy.matrixAutoUpdate = false;
  const camera = new OrthographicCamera();
  camera.up.set(0, 0, -1);
  const mainView = { value: new Matrix4() };
  const captureMaterials = new WeakMap<
    Material,
    { material: Material; version: number; dispose: () => void }
  >();

  function captureMaterial(source: Material) {
    const cached = captureMaterials.get(source);
    if (cached?.version === source.version) return cached.material;
    cached?.dispose();

    // The cached sun shadow atlas follows the main camera, so its cascade
    // split depths must be measured from that same view.
    const material = source.clone();
    material.defines = { ...source.defines, TERRAIN_CONTACT_CAPTURE: 1 };
    material.customProgramCacheKey = () =>
      `${source.customProgramCacheKey()}|terrain-contact`;
    material.onBeforeCompile = (shader, renderer) => {
      source.onBeforeCompile(shader, renderer);
      shader.uniforms.terrainContactMainView = mainView;
      shader.vertexShader = insertAfterChunk(
        shader.vertexShader,
        "common",
        "uniform mat4 terrainContactMainView;",
      );
      shader.vertexShader = insertAfterChunk(
        shader.vertexShader,
        "shadowmap_vertex",
        `#if defined(USE_SHADOWMAP) && NUM_SUN_LIGHT_SHADOWS > 0
  vSunShadowWorldPosition.w = -(terrainContactMainView * worldPosition).z;
#endif`,
      );
    };
    const dispose = () => {
      source.removeEventListener("dispose", dispose);
      captureMaterials.delete(source);
      material.dispose();
    };
    captureMaterials.set(source, {
      material,
      version: source.version,
      dispose,
    });
    source.addEventListener("dispose", dispose);
    return material;
  }

  return (frame, bounds, width, height) => {
    const { renderer, scene: world } = frame;
    if (
      !terrain.visible ||
      renderer.xr.isPresenting ||
      renderer.getContext().isContextLost()
    )
      return;
    const spanX = 1 / bounds.z;
    const spanZ = 1 / bounds.w;
    if (!Number.isFinite(spanX + spanZ) || spanX <= 0 || spanZ <= 0) return;

    terrain.updateWorldMatrix(true, false);
    scene.environment = world.environment;
    scene.environmentIntensity = world.environmentIntensity;
    scene.environmentRotation.copy(world.environmentRotation);
    let awaitingShadows = false;
    let cascadedShadows = false;
    world.traverseVisible((object) => {
      if (!object.layers.test(frame.camera.layers)) return;
      if (object instanceof DirectionalLight || object instanceof SunLight) {
        const light = object.clone(false);
        // Borrow the read-only shadow configuration and GPU allocation from
        // the main renderer. Shadow writes are disabled for this pass.
        if (light.castShadow && renderer.shadowMap.enabled) {
          if (terrain.receiveShadow && !object.shadow.map)
            awaitingShadows = true;
          light.shadow = object.shadow;
          if (object instanceof SunLight) cascadedShadows = true;
        }
        light.position.setFromMatrixPosition(object.matrixWorld);
        light.matrixAutoUpdate = true;
        if (
          light instanceof DirectionalLight &&
          object instanceof DirectionalLight
        ) {
          light.target.position.setFromMatrixPosition(
            object.target.matrixWorld,
          );
          light.target.matrixAutoUpdate = true;
          scene.add(light.target);
        }
        scene.add(light);
      } else if (
        object instanceof AmbientLight ||
        object instanceof HemisphereLight
      ) {
        const light = object.clone(false);
        light.position.setFromMatrixPosition(object.matrixWorld);
        light.matrixAutoUpdate = true;
        scene.add(light);
      }
    });
    if (awaitingShadows) {
      scene.clear();
      return;
    }

    proxy.matrix.copy(terrain.matrixWorld);
    proxy.matrixWorldNeedsUpdate = true;
    proxy.receiveShadow = terrain.receiveShadow;
    const { material } = terrain;
    if (cascadedShadows && terrain.receiveShadow) {
      frame.camera.updateWorldMatrix(true, false);
      mainView.value.copy(frame.camera.matrixWorldInverse);
    }
    proxy.material = Array.isArray(material)
      ? material.map(captureMaterial)
      : captureMaterial(material);
    if (repeat) {
      const { size, material: pooled } = repeat;
      const baseX = terrain.matrixWorld.elements[12] - size / 2;
      const baseZ = terrain.matrixWorld.elements[14] - size / 2;
      const firstX = Math.floor((bounds.x - baseX) / size);
      const firstZ = Math.floor((bounds.y - baseZ) / size);
      const endX = Math.ceil((bounds.x + spanX - baseX) / size);
      const endZ = Math.ceil((bounds.y + spanZ - baseZ) / size);
      for (let z = firstZ; z < endZ; z++) {
        for (let x = firstX; x < endX; x++) {
          // The native heightfield repeats. Only tile (0, 0) has the
          // mission's cutouts and fixture light texture.
          if (x === 0 && z === 0) {
            scene.add(proxy);
          } else {
            const tile = new Mesh(terrain.geometry, captureMaterial(pooled));
            tile.receiveShadow = proxy.receiveShadow;
            tile.matrixAutoUpdate = false;
            tile.matrix.copy(proxy.matrix);
            tile.matrix.elements[12] += x * size;
            tile.matrix.elements[14] += z * size;
            tile.matrixWorldNeedsUpdate = true;
            scene.add(tile);
          }
        }
      }
    } else {
      scene.add(proxy);
    }

    const x = bounds.x + spanX / 2;
    const z = bounds.y + spanZ / 2;
    camera.left = -spanX / 2;
    camera.right = spanX / 2;
    camera.top = spanZ / 2;
    camera.bottom = -spanZ / 2;
    camera.near = 0.1;
    camera.far = maxHeight - minHeight + 2;
    camera.position.set(x, maxHeight + 1, z);
    camera.lookAt(x, minHeight, z);
    camera.updateProjectionMatrix();

    // Three writes linear values to ordinary targets and the sRGB attachment
    // encodes on write, preserving the dark terrain colors in eight bits.
    const target = new WebGLRenderTarget(width, height, {
      colorSpace: SRGBColorSpace,
    });
    const rgba = new Uint8Array(width * height * 4);
    const previousTarget = renderer.getRenderTarget();
    const previousCubeFace = renderer.getActiveCubeFace();
    const previousMip = renderer.getActiveMipmapLevel();
    const clearColor = renderer.getClearColor(new Color());
    const clearAlpha = renderer.getClearAlpha();
    const { autoClear, autoClearColor, autoClearDepth, autoClearStencil } =
      renderer;
    const shadows = renderer.shadowMap;
    const autoUpdate = shadows.autoUpdate;
    const needsUpdate = shadows.needsUpdate;
    let readback: ReturnType<typeof renderer.readRenderTargetPixelsAsync>;
    try {
      shadows.autoUpdate = false;
      shadows.needsUpdate = false;
      renderer.autoClear =
        renderer.autoClearColor =
        renderer.autoClearDepth =
          true;
      renderer.autoClearStencil = false;
      renderer.setRenderTarget(target);
      renderer.setClearColor(0, 0);
      renderer.render(scene, camera);
      readback = renderer.readRenderTargetPixelsAsync(
        target,
        0,
        0,
        width,
        height,
        rgba,
      );
    } catch (error) {
      readback = Promise.reject(error);
    } finally {
      renderer.setRenderTarget(previousTarget, previousCubeFace, previousMip);
      renderer.setClearColor(clearColor, clearAlpha);
      renderer.autoClear = autoClear;
      renderer.autoClearColor = autoClearColor;
      renderer.autoClearDepth = autoClearDepth;
      renderer.autoClearStencil = autoClearStencil;
      shadows.autoUpdate = autoUpdate;
      shadows.needsUpdate = needsUpdate;
      scene.clear();
    }

    return readback
      .then((pixels) => {
        if (!pixels || renderer.getContext().isContextLost()) return;
        // WebGL reads bottom to top. Flip to match the contact field's +Z.
        const rowBytes = width * 4;
        const row = new Uint8Array(rowBytes);
        for (let y = 0; y < Math.floor(height / 2); y++) {
          const a = y * rowBytes;
          const b = (height - 1 - y) * rowBytes;
          row.set(rgba.subarray(a, a + rowBytes));
          rgba.copyWithin(a, b, b + rowBytes);
          rgba.set(row, b);
        }
        return rgba;
      })
      .finally(() => target.dispose());
  };
}
