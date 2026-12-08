import {
  DataTexture,
  LinearFilter,
  Vector4,
  type Object3D,
  type Texture,
} from "three";
import type { DIFLighting } from "../dif/difLighting";
import {
  castTerrainRay,
  terrainHeightAt,
  terrainHoleAt,
  type Vec3,
} from "../collision/terrainCollision";
import {
  castInteriorRay,
  interiorColliderVersion,
} from "../collision/worldCollision";
import { settingsStore } from "../state/settingsStore";
import type { TerrainFixtureLightmapUniforms } from "../terrainMaterial";
import { transparentTexture } from "../textureUtils";
import { FramePriority } from "../engine/framePriority";
import type { GameEngine } from "../engine/gameEngine";
import { reaction } from "../engine/storeReaction";
import { onTerrainLightmapInvalidated } from "../engine/terrainLightmapControl";
import {
  collectInteriorTerrainEmitters,
  type InteriorTerrainEmitter,
} from "./interiorTerrainEmitters";
import { collectInteriorTerrainBounce } from "./interiorTerrainBounce";

interface FixtureSources {
  emitters: Set<readonly InteriorTerrainEmitter[]>;
  direct: Set<readonly InteriorTerrainEmitter[]>;
  revision: number;
  changed: Set<() => void>;
}

const sources = new WeakMap<GameEngine, FixtureSources>();

function fixtureSources(engine: GameEngine) {
  let state = sources.get(engine);
  if (!state) {
    state = {
      emitters: new Set(),
      direct: new Set(),
      revision: 0,
      changed: new Set(),
    };
    sources.set(engine, state);
  }
  return state;
}

export function getDirectFixtureSources(engine: GameEngine): {
  readonly direct: ReadonlySet<readonly InteriorTerrainEmitter[]>;
  readonly revision: number;
} {
  return fixtureSources(engine);
}

/** Each installed building owns one set of world-space fixture sources. */
export function bindInteriorTerrainEmitters(
  engine: GameEngine,
  placement: Object3D,
  lighting: DIFLighting,
  fixtures: ReadonlySet<string>,
  exteriorAlbedos: () => ReadonlyMap<string, Texture>,
) {
  const state = fixtureSources(engine);
  let current: readonly InteriorTerrainEmitter[] = [];
  let directSources: readonly InteriorTerrainEmitter[] = [];
  const publish = (next: readonly InteriorTerrainEmitter[], direct = next) => {
    if (!current.length && !next.length) return;
    state.direct.delete(directSources);
    directSources = direct;
    if (direct.length) state.direct.add(direct);
    state.revision++;
    state.emitters.delete(current);
    current = next;
    if (next.length) state.emitters.add(next);
    for (const changed of state.changed) changed();
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const update = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      placement.updateWorldMatrix(true, false);
      const { model, alarmState } = lighting;
      const albedos = exteriorAlbedos();
      const direct = collectInteriorTerrainEmitters(
        model,
        placement.matrixWorld,
        albedos,
        alarmState,
        fixtures,
      );
      const bounce = collectInteriorTerrainBounce(
        model,
        placement.matrixWorld,
        albedos,
        direct,
        alarmState,
        fixtures,
      );
      publish([...direct, ...bounce], direct);
    }, 60);
  };
  update();
  return {
    update,
    dispose() {
      clearTimeout(timer);
      publish([]);
    },
  };
}

type TerrainBounds = { minX: number; minZ: number; size: number };

const TEXEL_SIZE = 0.65;
const LIMIT = 2048;
const RAY_BIAS = 0.1;
const SUBTEXEL_PRECISION = 128;
const MAX_CHANNEL = 255 * SUBTEXEL_PRECISION;

/** Locally rasterize the fixtures into a world-aligned, non-repeating RGB map.
 * Work scales with the sum of the fixture footprints, not the terrain area. */
export function bakeTerrainFixtureLightmap(
  emitters: readonly InteriorTerrainEmitter[],
  terrain: TerrainBounds,
) {
  const windows = emitters.flatMap((emitter) => {
    const { center, axis, halfLength, radius } = emitter;
    const reachX = Math.abs(axis.x) * halfLength + radius;
    const reachZ = Math.abs(axis.z) * halfLength + radius;
    const x0 = Math.max(terrain.minX, center.x - reachX);
    const z0 = Math.max(terrain.minZ, center.z - reachZ);
    const x1 = Math.min(terrain.minX + terrain.size, center.x + reachX);
    const z1 = Math.min(terrain.minZ + terrain.size, center.z + reachZ);
    return x0 < x1 && z0 < z1 ? [{ emitter, x0, z0, x1, z1 }] : [];
  });
  if (!windows.length) return;

  // Padding keeps the filtered footprint clear of the atlas border.
  const minX = Math.min(...windows.map((w) => w.x0)) - TEXEL_SIZE;
  const minZ = Math.min(...windows.map((w) => w.z0)) - TEXEL_SIZE;
  const sizeX = Math.max(...windows.map((w) => w.x1)) + TEXEL_SIZE - minX;
  const sizeZ = Math.max(...windows.map((w) => w.z1)) + TEXEL_SIZE - minZ;
  const width = Math.min(LIMIT, Math.ceil(sizeX / TEXEL_SIZE));
  const height = Math.min(LIMIT, Math.ceil(sizeZ / TEXEL_SIZE));
  const dx = sizeX / width;
  const dz = sizeZ / height;
  const bounds = new Vector4(minX, minZ, 1 / sizeX, 1 / sizeZ);
  // Keep faint reflected contributions below one output byte until the sum
  // is complete. The uploaded texture is still a single RGBA8 map.
  const light = new Uint16Array(width * height * 3);

  const from: Vec3 = [0, 0, 0];
  const to: Vec3 = [0, 0, 0];
  const slope = { x: 0, y: 0 };
  let hasLight = false;

  function lightRow(
    { emitter, x0, x1 }: (typeof windows)[number],
    row: number,
  ) {
    const { center, normal, axis, halfLength, radius, radiance } = emitter;
    const col0 = Math.max(0, Math.floor((x0 - minX) / dx));
    const col1 = Math.min(width, Math.ceil((x1 - minX) / dx));
    const z = minZ + (row + 0.5) * dz;
    for (let col = col0; col < col1; col++) {
      const x = minX + (col + 0.5) * dx;
      const y = terrainHeightAt(z, x, slope);
      if (y === null || terrainHoleAt(z, x)) continue;
      // A strip is sampled at its closest point, so bridge sections read as
      // a line of light instead of a row of point spots.
      const projection =
        axis.x * (x - center.x) +
        axis.y * (y - center.y) +
        axis.z * (z - center.z);
      const along = Math.max(-halfLength, Math.min(halfLength, projection));
      const lightX = center.x + along * axis.x;
      const lightY = center.y + along * axis.y;
      const lightZ = center.z + along * axis.z;
      const lx = lightX - x;
      const ly = lightY - y;
      const lz = lightZ - z;
      const distance = Math.hypot(lx, ly, lz);
      if (distance < 0.01 || distance >= radius) continue;
      const exit = -(normal.x * lx + normal.y * ly + normal.z * lz) / distance;
      const incident =
        (ly - slope.y * lx - slope.x * lz) /
        (distance * Math.hypot(1, slope.x, slope.y));
      if (exit <= 0 || incident <= 0) continue;
      // Soft near field and a smooth fade to zero at the footprint edge.
      const fade = 1 - (distance / radius) ** 2;
      const attenuation = (fade * fade) / (1 + (distance / 3.25) ** 2);
      const strength =
        3 * MAX_CHANNEL * Math.min(1, exit * 2) * incident * attenuation;
      if (strength * Math.max(radiance.r, radiance.g, radiance.b) < 0.5)
        continue;
      from[0] = z;
      from[1] = x;
      from[2] = y + RAY_BIAS;
      to[0] = lightZ + normal.z * RAY_BIAS;
      to[1] = lightX + normal.x * RAY_BIAS;
      to[2] = lightY + normal.y * RAY_BIAS;
      if (castTerrainRay(from, to) || castInteriorRay(from, to)) continue;
      const i = (row * width + col) * 3;
      light[i] = Math.min(
        MAX_CHANNEL,
        light[i] + Math.round(radiance.r * strength),
      );
      light[i + 1] = Math.min(
        MAX_CHANNEL,
        light[i + 1] + Math.round(radiance.g * strength),
      );
      light[i + 2] = Math.min(
        MAX_CHANNEL,
        light[i + 2] + Math.round(radiance.b * strength),
      );
      hasLight = true;
    }
  }

  let index = 0;
  let row = 0;
  return {
    bounds,
    step(budget: number) {
      const deadline = performance.now() + budget;
      while (index < windows.length) {
        const window = windows[index];
        row = Math.max(row, Math.floor((window.z0 - minZ) / dz));
        const end = Math.min(height, Math.ceil((window.z1 - minZ) / dz));
        while (row < end) {
          lightRow(window, row++);
          if (performance.now() >= deadline) return false;
        }
        row = 0;
        index++;
      }
      return true;
    },
    finish() {
      if (!hasLight) return;
      const texels = new Uint8Array(width * height * 4);
      for (let i = 0, j = 0; i < light.length; i += 3, j += 4) {
        texels[j] = Math.round(light[i] / SUBTEXEL_PRECISION);
        texels[j + 1] = Math.round(light[i + 1] / SUBTEXEL_PRECISION);
        texels[j + 2] = Math.round(light[i + 2] / SUBTEXEL_PRECISION);
        texels[j + 3] = 255;
      }
      const texture = new DataTexture(texels, width, height);
      texture.name = "Terrain fixture lightmap";
      texture.minFilter = texture.magFilter = LinearFilter;
      texture.needsUpdate = true;
      return texture;
    },
  };
}

export function bindTerrainFixtureLightmap(
  engine: GameEngine,
  terrain: TerrainBounds,
  uniforms: TerrainFixtureLightmapUniforms,
) {
  const state = fixtureSources(engine);
  let bake: ReturnType<typeof bakeTerrainFixtureLightmap>;
  let installed: DataTexture | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let occluderVersion = -1;
  const applyGain = () => {
    uniforms.terrainFixtureGain.value = installed
      ? 2 * settingsStore.getState().exteriorFixtureGlow
      : 0;
    engine.invalidate();
  };
  const setMap = (map?: DataTexture) => {
    installed?.dispose();
    installed = map;
    uniforms.terrainFixtureMap.value = map ?? transparentTexture;
    applyGain();
  };
  const schedule = () => {
    clearTimeout(timer);
    // As interiors and textures stream in, cluster the updates before
    // starting visibility rays. Draw only the completed bake.
    bake = undefined;
    timer = setTimeout(() => {
      timer = undefined;
      occluderVersion = interiorColliderVersion();
      bake = bakeTerrainFixtureLightmap([...state.emitters].flat(), terrain);
      if (!bake && installed) setMap();
      if (bake) engine.invalidate();
    }, 120);
  };
  state.changed.add(schedule);
  const stopOccluders = onTerrainLightmapInvalidated(() => {
    if (
      state.emitters.size &&
      !timer &&
      occluderVersion !== interiorColliderVersion()
    )
      schedule();
  });
  const stopGain = reaction(
    settingsStore,
    (s) => s.exteriorFixtureGlow,
    applyGain,
  );
  const stopStep = engine.scheduler.add(FramePriority.PostCamera, () => {
    if (!bake) return;
    if (bake.step(3)) {
      uniforms.terrainFixtureBounds.value.copy(bake.bounds);
      setMap(bake.finish());
      bake = undefined;
    } else engine.invalidate();
  });
  if (state.emitters.size) schedule();

  return () => {
    state.changed.delete(schedule);
    stopOccluders();
    stopGain();
    stopStep();
    clearTimeout(timer);
    installed?.dispose();
  };
}
