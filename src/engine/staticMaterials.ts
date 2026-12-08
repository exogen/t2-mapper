import type { RenderProfile, TreePaintRole } from "../assets/renderProfiles";
import type { DTSShape } from "../dts/dtsModel";
import type { TreeMeshParts } from "../dts/bakedStaticShape";
import { isModernFeatureEnabled, isModernRendering } from "../graphicsSettings";
import { renderProfileUrl, shapeToUrl, textureToUrl } from "../loaders";
import { createLogger } from "../logger";
import type { TreeGround } from "../modern/treeGround";
import { settingsStore } from "../state/settingsStore";
import { normalizePath } from "../stringUtils";
import type { GameEngine } from "./gameEngine";
import { combineCleanups, installWhenReady, reaction } from "./storeReaction";

const log = createLogger("StaticMaterials");

function lazyModule<T>(importModule: () => Promise<T>) {
  let ready: T | undefined;
  let pending: Promise<T> | undefined;
  return {
    get ready() {
      return ready;
    },
    load() {
      return (pending ??= importModule().then(
        (module) => (ready = module),
        (error: unknown) => {
          pending = undefined;
          throw error;
        },
      ));
    },
  };
}

const treeGround = lazyModule(() => import("../modern/treeGround"));
const treeSurfaces = lazyModule(() => import("../modern/treeSurfaces"));
const modernTrees = lazyModule(() => import("../modern/modernTrees"));
const physicalSurfaces = lazyModule(() => import("../modern/staticSurface"));
const renderProfiles = lazyModule(() => import("../assets/renderProfiles"));

function findSource(resolve: () => string): string | undefined {
  try {
    return resolve();
  } catch {
    // A missing native resource has no companion.
    return undefined;
  }
}

function declaredProfile(engine: GameEngine, source?: string) {
  if (!source || !renderProfileUrl(source)) return;
  const assets = engine.sceneAssets;
  if (renderProfiles.ready)
    return renderProfiles.ready.loadRenderProfile(source, assets);
  return renderProfiles.load().then(({ loadRenderProfile }) => {
    if (isModernRendering(settingsStore.getState()))
      return loadRenderProfile(source, assets);
  });
}

interface StaticSurfaceContext {
  name: string;
  anisotropy: number;
  bakedParts?: TreeMeshParts;
  profile?: Promise<RenderProfile | undefined>;
  registerSite(
    ground: NonNullable<typeof treeGround.ready>,
  ): TreeGround | undefined;
}

function bindModernSurfaces(
  engine: GameEngine,
  scene: DTSShape,
  context?: StaticSurfaceContext,
) {
  const assets = engine.sceneAssets;
  const onError = (error: unknown) => {
    if (!assets.disposed)
      log.warn(
        "Unable to install shape materials %s: %o",
        context?.name ?? "",
        error,
      );
  };
  const requireCompanion = !context;
  const names = scene.data.materials.map(({ name }) =>
    normalizePath(name).toLowerCase(),
  );
  const paints = [...new Set(names)].flatMap((name) => {
    if (!name) return [];
    const profile = declaredProfile(
      engine,
      findSource(() => textureToUrl(name, null)),
    );
    return profile ? [[name, profile] as const] : [];
  });
  const installPhysical = (
    module: NonNullable<typeof physicalSurfaces.ready>,
  ) => {
    if (!assets.disposed)
      return module.installPhysicalShapeSurfaces(engine, scene, {
        requireCompanion,
      });
  };
  const bindPhysical = () =>
    physicalSurfaces.ready
      ? installPhysical(physicalSurfaces.ready)
      : installWhenReady(physicalSurfaces.load(), installPhysical, onError);
  if (!context?.profile && !paints.length && !context?.bakedParts)
    return bindPhysical();

  const profiles = Promise.all([
    context?.profile,
    Promise.all(
      paints.map(async ([name, paint]) => [name, await paint] as const),
    ),
  ]);
  return installWhenReady(
    profiles,
    ([profile, selectedPaints]) => {
      if (assets.disposed) return;
      const roles = new Map<string, TreePaintRole>();
      for (const [name, paint] of selectedPaints) {
        if (paint?.treePaint) roles.set(name, paint.treePaint);
      }
      // The shape can specify a paint layout for its UVs even when an override
      // replaces the albedo. The tree renderer checks compatibility separately.
      for (const [slot, role] of Object.entries(profile?.treeSlots ?? {}))
        roles.set(slot, role);

      const parts = context?.bakedParts;
      if (!roles.size && !parts) return bindPhysical();

      return installWhenReady(
        Promise.all([
          physicalSurfaces.ready ?? physicalSurfaces.load(),
          treeSurfaces.ready ?? treeSurfaces.load(),
          parts && (modernTrees.ready ?? modernTrees.load()),
          parts &&
            profile?.treeGround &&
            (treeGround.ready ?? treeGround.load()),
        ]),
        ([surface, trees, modern, ground]) => {
          if (assets.disposed) return;
          const site = ground && context?.registerSite(ground);
          const maps = trees.createTreeSurfaceMaps(
            engine,
            context?.anisotropy ?? 1,
            roles,
          );
          const releaseCanopy =
            context && !modern
              ? reaction(
                  settingsStore,
                  (s) => isModernFeatureEnabled(s, "modernLightning"),
                  (enabled) =>
                    enabled && !assets.disposed
                      ? trees.bindNativeCanopyDepth(engine, scene, roles)
                      : undefined,
                )
              : undefined;
          const releaseTree =
            modern && parts
              ? modern.installModernTree(engine, scene, parts, maps, site)
              : undefined;
          const releaseStatic = surface.installPhysicalShapeSurfaces(
            engine,
            scene,
            {
              requireCompanion,
              preset: (slot) => maps.preset(names[slot], requireCompanion),
            },
          );
          return combineCleanups(
            maps.dispose,
            releaseCanopy,
            releaseTree,
            releaseStatic,
          );
        },
        onError,
      );
    },
    onError,
  );
}

/** Install material effects on the already-selected shape. */
export function bindStaticMaterials(
  engine: GameEngine,
  scene: DTSShape,
  name: string,
  anisotropy: number,
  bakedParts?: TreeMeshParts,
) {
  const assets = engine.sceneAssets;
  let site: TreeGround | undefined;
  const registerSite = (ground: NonNullable<typeof treeGround.ready>) =>
    (site ??= ground.registerTreeGround(engine, scene));
  const stop = reaction(settingsStore, isModernRendering, (enabled) => {
    if (!enabled || assets.disposed) return;
    const profile = declaredProfile(
      engine,
      findSource(() => shapeToUrl(name)),
    );
    const stopSite =
      profile &&
      installWhenReady(
        profile,
        (value) => {
          if (!value?.treeGround || assets.disposed) return;
          return reaction(
            settingsStore,
            (s) =>
              isModernFeatureEnabled(s, "modernTrees") ||
              isModernFeatureEnabled(s, "terrainGrass"),
            (enabled) => {
              if (!enabled || site || assets.disposed) return;
              if (treeGround.ready) {
                registerSite(treeGround.ready);
                return;
              }
              return installWhenReady(
                treeGround.load(),
                (ground) => {
                  if (!assets.disposed) registerSite(ground);
                },
                (error) => {
                  if (!assets.disposed)
                    log.warn(
                      "Unable to install tree ground %s: %o",
                      name,
                      error,
                    );
                },
              );
            },
          );
        },
        (error) => {
          if (!assets.disposed)
            log.warn("Unable to load shape profile %s: %o", name, error);
        },
      );
    const stopSurfaces = reaction(
      settingsStore,
      (s) => !!bakedParts && isModernFeatureEnabled(s, "modernTrees"),
      (tree) => {
        if (assets.disposed) return;
        return assets.bindTextures(
          () =>
            bindModernSurfaces(engine, scene, {
              name,
              anisotropy,
              bakedParts: tree ? bakedParts : undefined,
              profile,
              registerSite,
            }),
          () => true,
        );
      },
    );
    return combineCleanups(stopSite, stopSurfaces);
  });
  return combineCleanups(() => site?.dispose(), stop);
}

/** Native shapes with a matching texture companion share the material path. */
export function bindShapeCompanionMaterials(
  engine: GameEngine,
  scene: DTSShape,
) {
  const assets = engine.sceneAssets;
  return reaction(settingsStore, isModernRendering, (enabled) => {
    if (!enabled || assets.disposed) return;
    return assets.bindTextures(
      () => bindModernSurfaces(engine, scene),
      () => true,
    );
  });
}
