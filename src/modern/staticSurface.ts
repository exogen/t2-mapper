import { loadSurfaceTexture } from "../assets/compressedTextures";
import {
  MeshLambertMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  type MeshPhysicalMaterialParameters,
  type Mesh,
  type Material,
  type Texture,
} from "three";
import {
  bitmapTextureUrl,
  loadBitmapTextureAsync,
} from "../assets/bitmapTextures";
import {
  applyDTSMaterialMaps,
  getDTSMaterialMapConfiguration,
} from "../dts/dtsMaterialMaps";
import { copyDTSVisibilityState, type DTSShape } from "../dts/dtsModel";
import { observeVisibleDTSMeshes } from "../dts/dtsScene";
import type { DTSImageAnimation } from "../dts/dtsTextures";
import { DTSMaterialFlags } from "../dts/dtsTypes";
import { getIflFrameSource } from "../iflAtlas";
import { defaultShapeLightUniforms } from "../shapeLighting";
import { injectRainWetness } from "./rainSurfaceShader";
import {
  injectStaticLighting,
  staticMaterialParameters,
} from "./staticLighting";
import type { GameEngine } from "../engine/gameEngine";
import { bindOutdoorSky } from "./outdoorSky";
import { surfaceMapUrl } from "../loaders";
import { createLogger } from "../logger";
import { setupTexture } from "../textureUtils";
import { FramePriority } from "../engine/framePriority";
import { trackWeatherMaterial } from "../engine/weatherShaders";
import type { SceneAssets } from "../assets/sceneAssets";
import type { ShaderSource } from "../shaderUtils";
import { combineCleanups } from "../engine/storeReaction";

const log = createLogger("ShapeSurfaceMaps");

export interface ShapeSurfacePreset {
  key: string;
  lighting?: Parameters<typeof injectStaticLighting>[2];
  wetness?: Parameters<typeof injectRainWetness>[1];
  physical?: MeshPhysicalMaterialParameters;
  bind?(material: MeshStandardMaterial): (() => void) | void;
  inject?(shader: ShaderSource): void;
  mapCompanions?: boolean;
}

interface ShapeSurfaceOptions {
  requireCompanion?: boolean;
  preset?(slot: number): ShapeSurfacePreset | undefined;
}

function companionMaps(url: string) {
  const normal = surfaceMapUrl(url, "normal");
  const orm = surfaceMapUrl(url, "orm");
  const roughness = orm ? undefined : surfaceMapUrl(url, "roughness");
  if (normal || orm || roughness) return { normal, orm, roughness };
}

interface CompanionTextures {
  normal: Texture | null;
  orm: Texture | null;
  roughness: Texture | null;
}

async function loadCompanionTextures(
  engine: GameEngine,
  urls: NonNullable<ReturnType<typeof companionMaps>>,
  albedo: Texture,
  textures: SceneAssets,
  packed = false,
): Promise<CompanionTextures | undefined> {
  const load = (url?: string) =>
    url
      ? loadSurfaceTexture(
          url,
          engine.currentHost?.renderer,
          textures,
          albedo.anisotropy,
          (image) => loadBitmapTextureAsync(image, textures),
        ).catch((error: unknown) => {
          if (!textures.disposed)
            log.warn(
              "Using base shape material after %s failed: %o",
              url,
              error,
            );
          return null;
        })
      : null;
  const [normal, orm, roughness] = await Promise.all([
    load(urls.normal),
    load(urls.orm),
    load(urls.roughness),
  ]);
  if (textures.disposed || !(normal || orm || roughness)) return;
  const createSampler = (loaded: Texture | null) => {
    if (!loaded) return null;
    const map = setupTexture(loaded.clone(), {
      anisotropy: albedo.anisotropy,
      noColorSpace: true,
    });
    map.wrapS = albedo.wrapS;
    map.wrapT = albedo.wrapT;
    map.channel = albedo.channel;
    // A frame companion covers the frame's UVs. Only albedo was packed.
    if (!packed) {
      map.offset.copy(albedo.offset);
      map.repeat.copy(albedo.repeat);
      map.center.copy(albedo.center);
      map.rotation = albedo.rotation;
      map.matrixAutoUpdate = albedo.matrixAutoUpdate;
      map.matrix.copy(albedo.matrix);
    }
    return map;
  };
  return {
    normal: createSampler(normal),
    orm: createSampler(orm),
    roughness: createSampler(roughness),
  };
}

function disposeCompanionTextures(maps?: CompanionTextures) {
  maps?.normal?.dispose();
  maps?.orm?.dispose();
  maps?.roughness?.dispose();
}

const animationCompanionKey = {};
type FrameCompanions = Map<Texture, { maps?: CompanionTextures }>;

function animationCompanions(
  engine: GameEngine,
  textures: SceneAssets,
  animation: DTSImageAnimation,
): FrameCompanions {
  const cache = textures.cache<DTSImageAnimation, FrameCompanions>(
    animationCompanionKey,
    (frames) => {
      for (const { maps } of frames.values()) disposeCompanionTextures(maps);
    },
  );
  const cached = cache.get(animation);
  if (cached) return cached;
  const companions: FrameCompanions = new Map();
  cache.set(animation, companions);
  for (const albedo of new Set(
    animation.frames.map(({ texture }) => texture),
  )) {
    const frame = getIflFrameSource(albedo);
    const url = frame?.url ?? bitmapTextureUrl(albedo);
    const urls = url && companionMaps(url);
    if (!urls) continue;
    const entry: { maps?: CompanionTextures } = {};
    companions.set(albedo, entry);
    void loadCompanionTextures(
      engine,
      urls,
      albedo,
      textures,
      frame?.packed,
    ).then((maps) => {
      if (!maps) return;
      if (textures.disposed) disposeCompanionTextures(maps);
      else {
        entry.maps = maps;
        engine.invalidate();
      }
    });
  }
  return companions;
}

function bindCompanionMaps(
  engine: GameEngine,
  material: MeshStandardMaterial,
  readAnimation?: () => DTSImageAnimation | undefined,
) {
  const baseline = {
    normalMap: material.normalMap,
    aoMap: material.aoMap,
    roughnessMap: material.roughnessMap,
    metalnessMap: material.metalnessMap,
    roughness: material.roughness,
    metalness: material.metalness,
  };
  const before = material.onBeforeRender;
  let active = true;
  let sampler: Texture | null | undefined;
  let source: Texture["source"] | undefined;
  let sourceUrl: string | undefined;
  let owner: SceneAssets | undefined;
  let request = 0;
  let owned: CompanionTextures | undefined;
  let applied: CompanionTextures | undefined;
  function apply(maps?: CompanionTextures) {
    if (applied === maps) return;
    applied = maps;
    const normalMap = maps?.normal ?? baseline.normalMap;
    const aoMap = maps?.orm ?? baseline.aoMap;
    const roughnessMap = maps?.orm ?? maps?.roughness ?? baseline.roughnessMap;
    const metalnessMap = maps?.orm ?? baseline.metalnessMap;
    if (
      material.normalMap?.channel !== normalMap?.channel ||
      material.aoMap?.channel !== aoMap?.channel ||
      material.roughnessMap?.channel !== roughnessMap?.channel ||
      material.metalnessMap?.channel !== metalnessMap?.channel
    ) {
      material.needsUpdate = true;
    }
    material.normalMap = normalMap;
    material.aoMap = aoMap;
    material.roughnessMap = roughnessMap;
    material.metalnessMap = metalnessMap;
    material.roughness = maps && roughnessMap ? 1 : baseline.roughness;
    material.metalness = maps?.orm ? 1 : baseline.metalness;
  }
  function update() {
    const albedo = material.map;
    const next = albedo?.source;
    const frame = getIflFrameSource(albedo);
    const animation = readAnimation?.();
    const url = frame?.url ?? bitmapTextureUrl(albedo);
    const textures = url || animation ? engine.sceneAssets.textures : undefined;
    const entry =
      albedo && textures && animation
        ? animationCompanions(engine, textures, animation).get(albedo)
        : undefined;
    const changed =
      albedo !== sampler ||
      next !== source ||
      url !== sourceUrl ||
      textures !== owner;
    if (changed) request++;
    sampler = albedo;
    source = next;
    sourceUrl = url;
    owner = textures;
    if (entry || frame || changed) {
      apply(entry?.maps);
      disposeCompanionTextures(owned);
      owned = undefined;
    }
    if (entry || frame || !changed || !albedo || !url || !textures) return;
    const urls = companionMaps(url);
    if (!urls) return;
    const generation = request;
    void loadCompanionTextures(engine, urls, albedo, textures).then((maps) => {
      if (
        !active ||
        generation !== request ||
        textures.disposed ||
        material.map !== albedo ||
        albedo.source !== next
      ) {
        disposeCompanionTextures(maps);
        return;
      }
      owned = maps;
      apply(maps);
      engine.invalidate();
    });
  }
  material.onBeforeRender = function (...args) {
    update();
    before.apply(this, args);
  };
  update();
  return () => {
    active = false;
    material.onBeforeRender = before;
    apply();
    disposeCompanionTextures(owned);
  };
}

/** Native DTS still owns the UVs, material animation, visibility and sorted draw groups. */
export function installPhysicalShapeSurfaces(
  engine: GameEngine,
  scene: DTSShape,
  { requireCompanion = true, preset }: ShapeSurfaceOptions = {},
) {
  const originals = new Map<
    Mesh,
    { material: Mesh["material"]; receiveShadow: boolean }
  >();
  const surfaces = new Map<
    MeshLambertMaterial,
    {
      material: MeshStandardMaterial;
      releaseSky: () => void;
      releaseMaps?: () => void;
    }
  >();
  const textureChecks = new Set<() => boolean>();
  const pending = new Set<() => boolean>();
  let stopPending: (() => void) | undefined;
  const watch = (update: () => boolean) => {
    pending.add(update);
    stopPending ??= engine.scheduler.add(FramePriority.PostCamera, () => {
      for (const check of pending) if (!check()) pending.delete(check);
      if (pending.size === 0) {
        stopPending?.();
        stopPending = undefined;
      }
    });
  };
  const stopTexturesChanged = requireCompanion
    ? engine.sceneAssets.onTexturesChanged(() => textureChecks.forEach(watch))
    : undefined;
  const checked = new WeakMap<MeshLambertMaterial, string>();
  const imageAnimation = (slot: number) =>
    scene.imageAnimations.find((animation) => animation.materialIndex === slot);
  const replace = (source: Material, slot: number) => {
    if (!(source instanceof MeshLambertMaterial)) return source;
    const existing = surfaces.get(source);
    if (existing) return existing.material;
    const animated =
      scene.data.materials[slot]?.flags & DTSMaterialFlags.IflMaterial;
    if (requireCompanion) {
      const animation = animated ? imageAnimation(slot) : undefined;
      const hasAnimatedMaps =
        animation &&
        animationCompanions(engine, engine.sceneAssets.textures, animation)
          .size;
      if (!hasAnimatedMaps) {
        const url = bitmapTextureUrl(source.map);
        if (!url || checked.get(source) === url) return source;
        checked.set(source, url);
        if (!companionMaps(url)) return source;
      }
    }
    const params = {
      ...staticMaterialParameters(source),
      bumpMap: source.bumpMap,
      bumpScale: source.bumpScale,
      roughness: 0.85,
      metalness: 0,
    };
    const finish = preset?.(slot);
    const material = finish?.physical
      ? new MeshPhysicalMaterial({ ...params, ...finish.physical })
      : source.specularMap
        ? new MeshPhysicalMaterial({
            ...params,
            specularColorMap: source.specularMap,
          })
        : new MeshStandardMaterial(params);
    copyDTSVisibilityState(source, material);
    trackWeatherMaterial(material);
    material.userData = { ...source.userData };
    const probe = source.userData.shapeLight ?? defaultShapeLightUniforms;
    material.customProgramCacheKey = () =>
      `dts-static-pbr-${finish?.key ?? "prop"}`;
    material.onBeforeCompile = (shader) => {
      injectStaticLighting(shader, probe, finish?.lighting);
      finish?.inject?.(shader);
      injectRainWetness(shader, finish?.wetness ?? "prop");
    };
    const releaseMaps = combineCleanups(
      finish?.bind?.(material),
      finish?.mapCompanions === false
        ? undefined
        : bindCompanionMaps(
            engine,
            material,
            animated ? () => imageAnimation(slot) : undefined,
          ),
    );
    const detail = getDTSMaterialMapConfiguration(source);
    if (detail) applyDTSMaterialMaps(material, detail.maps);
    const releaseSky = bindOutdoorSky(engine, material);
    surfaces.set(source, { material, releaseSky, releaseMaps });
    return material;
  };
  const stop = observeVisibleDTSMeshes(scene, (mesh, binding, used) => {
    const needsTexture = (source: Material, slot: number) => {
      if (!(source instanceof MeshLambertMaterial)) return false;
      const uncloakedMap = source.userData._originalMap as
        Texture | null | undefined;
      if (scene.data.materials[slot]?.flags & DTSMaterialFlags.IflMaterial) {
        const animation = imageAnimation(slot);
        // During a texture refresh the shared frame list can still point at the
        // retired atlas. Wait for its replacement before making the decision.
        return (
          !animation || animation.frames.some(({ texture }) => !texture.image)
        );
      }
      return Boolean(
        (source.map && !source.map.image) ||
        (uncloakedMap && source.map !== uncloakedMap),
      );
    };
    const update = () => {
      const original = mesh.material;
      let result: Material | Material[] | undefined;
      let pending = false;
      if (Array.isArray(original)) {
        for (const slot of used ?? []) {
          const source = original[slot];
          const material = replace(source, slot);
          if (material !== source) {
            const array = (result ??= original.slice()) as Material[];
            array[slot] = material;
          } else if (needsTexture(source, slot)) pending = true;
        }
      } else {
        const material = replace(original, binding.materialIndex);
        if (material !== original) result = material;
        else pending = needsTexture(original, binding.materialIndex);
      }
      if (result) {
        if (!originals.has(mesh))
          originals.set(mesh, {
            material: original,
            receiveShadow: mesh.receiveShadow,
          });
        mesh.material = result;
        mesh.receiveShadow = true;
        engine.invalidate();
      }
      return pending;
    };
    const needsCheck = update();
    if (!requireCompanion) return;
    const current = mesh.material;
    if (
      Array.isArray(current)
        ? [...(used ?? [])].some(
            (slot) => current[slot] instanceof MeshLambertMaterial,
          )
        : current instanceof MeshLambertMaterial
    ) {
      textureChecks.add(update);
      if (needsCheck) watch(update);
    }
  });
  engine.invalidate();
  return () => {
    stopTexturesChanged?.();
    stopPending?.();
    stop();
    for (const [mesh, original] of originals) Object.assign(mesh, original);
    for (const [source, { material, releaseSky, releaseMaps }] of surfaces) {
      // Restore the live IFL frame and opacity if an ambient sequence ran while enabled.
      source.map = material.map;
      source.opacity = material.opacity;
      source.transparent = material.transparent;
      source.alphaTest = material.alphaTest;
      source.depthWrite = material.depthWrite;
      Object.assign(source.userData, material.userData);
      source.needsUpdate = true;
      releaseMaps?.();
      releaseSky();
      material.dispose();
    }
    engine.invalidate();
  };
}
