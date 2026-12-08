import {
  Vector3,
  type Camera,
  type DirectionalLightShadow,
  type WebGLRenderer,
} from "three";
import type { SunLight } from "three/addons/lights/SunLight.js";
import type { DTSShadowCull } from "../dts/dtsModel";

/**
 * Classic world shadows update once when static casters change. Scene
 * lighting switches the renderer to per-frame updates for modern cascades.
 */
let renderer: WebGLRenderer | null = null;
let registration: object | undefined;

// A flash can request a render of its own shadow without redrawing the
// larger static sun map. Scene changes explicitly invalidate both levels.
const bakedSun = new WeakMap<WebGLRenderer, DirectionalLightShadow>();
const cascadeSun = new WeakMap<
  WebGLRenderer,
  { light: SunLight; cull: DTSShadowCull }
>();
const worldShadowRevisions = new WeakMap<WebGLRenderer, number>();
export function worldShadowRevision(renderer: WebGLRenderer) {
  return worldShadowRevisions.get(renderer) ?? 0;
}
export function registerBakedSun(
  renderer: WebGLRenderer,
  shadow: DirectionalLightShadow,
) {
  bakedSun.set(renderer, shadow);
  shadow.autoUpdate = false;
  shadow.needsUpdate = true;
  return () => {
    if (bakedSun.get(renderer) === shadow) bakedSun.delete(renderer);
  };
}

export function registerCascadeSun(renderer: WebGLRenderer, light: SunLight) {
  const sun = {
    light,
    cull: {
      direction: new Vector3(),
      frusta: Array.from({ length: light.shadow.getViewportCount() }, (_, i) =>
        light.shadow.getFrustum(i),
      ),
      padding: 0,
    },
  };
  cascadeSun.set(renderer, sun);
  return () => {
    if (cascadeSun.get(renderer) === sun) cascadeSun.delete(renderer);
  };
}

/** Fit the same light-space volumes Three will use, before it updates poses. */
export function prepareSunShadowCull(renderer: WebGLRenderer, camera: Camera) {
  const sun = cascadeSun.get(renderer);
  const map = renderer.shadowMap;
  if (
    !sun?.light.parent ||
    !sun.light.castShadow ||
    !map.enabled ||
    (!map.autoUpdate && !map.needsUpdate)
  )
    return;
  camera.updateWorldMatrix(true, false);
  sun.light.updateWorldMatrix(true, false);
  const shadow = sun.light.shadow;
  shadow.updateMatrices(sun.light, camera);
  const cull = sun.cull;
  cull.direction
    .setFromMatrixPosition(sun.light.matrixWorld)
    .negate()
    .normalize();
  let maxTexelDiagonal = 0;
  for (let i = 0; i < cull.frusta.length; i++) {
    const cascade = shadow.getCamera(i);
    const viewport = shadow.getViewport(i);
    maxTexelDiagonal = Math.max(
      maxTexelDiagonal,
      Math.hypot(
        (cascade.right - cascade.left) / (shadow.mapSize.x * viewport.z),
        (cascade.top - cascade.bottom) / (shadow.mapSize.y * viewport.w),
      ),
    );
  }
  cull.padding =
    maxTexelDiagonal * (shadow.radius + 1) + Math.abs(shadow.normalBias);
  return cull;
}

export function registerShadowRenderer(gl: WebGLRenderer | null): () => void {
  const owner = {};
  registration = owner;
  renderer = gl;
  const restore = () => {
    if (gl && registration === owner) invalidateShadows();
  };
  if (gl) {
    gl.shadowMap.autoUpdate = false;
    restore();
    gl.domElement.addEventListener("webglcontextrestored", restore);
  }
  return () => {
    gl?.domElement.removeEventListener("webglcontextrestored", restore);
    if (registration !== owner) return;
    registration = undefined;
    renderer = null;
  };
}

/**
 * Request a one-time shadow map re-render on the next frame. Call when
 * shadow casters change: terrain tiles mount or repool, interiors load,
 * or the sun light itself changes.
 */
export function invalidateShadows(): void {
  if (renderer) {
    worldShadowRevisions.set(renderer, worldShadowRevision(renderer) + 1);
    const sun = bakedSun.get(renderer);
    if (sun) sun.needsUpdate = true;
    renderer.shadowMap.needsUpdate = true;
  }
}
