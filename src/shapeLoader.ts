import { registerGroundEffectShape } from "./particles/groundEffectAssets";
import type { FileLoader, LoadingManager } from "three";
import { DTSLoader } from "./dts/dtsLoader";
import { dtsRequiresZeroBorderMipmaps } from "./dts/dtsTextures";
import { shapeSequenceSources } from "./dts/shapeSequenceSources";
import {
  getUrlForPath,
  modernShapeUrl,
  renderProfileUrl,
  textureToUrl,
} from "./loaders";
import type { CompanionShape } from "./modern/companionShape";
import { settingsStore } from "./state/settingsStore";
import { isModernRendering } from "./graphicsSettings";
import {
  loadBitmapTextureAsync,
  loadBitmapTextureInstance,
  promoteBitmapTexture,
} from "./assets/bitmapTextures";
import type { AssetLoadPriority } from "./assets/assetLoadQueue";
import { DTSMaterialFlags, type DTSShapeData } from "./dts/dtsTypes";
import { registerShapeSequences } from "./stream/shapeSequences";
import { registerShapeBounds } from "./stream/shapeBounds";
import type { DTSModel } from "./dts/dtsModel";
import {
  batchDTSRigidMeshes,
  getDTSRigidBatchSources,
} from "./dts/dtsRigidBatch";
import { loadShapeImageLists, promoteShapeImageLists } from "./iflAtlas";
import { repairBitmapSource } from "./assets/bitmapSourceRecovery";
import { bindBitmapSamplerSource } from "./assets/dtsTextureSampler";
import { markTextureSamplerUpdate } from "./textureUtils";
import {
  getSceneAssets,
  sharedSceneAssets,
  type SceneAssets,
} from "./assets/sceneAssets";
import { buildDTS, disposeDTSModel } from "./dts/dtsBuilder";

// Shape views and imperative effect pools request the same source model.
interface ShapeSource {
  companion?: CompanionShape;
  nativeUrl?: string;
  treeFeature?: boolean;
  parsed?: DTSShapeData;
  data?: Promise<DTSShapeData>;
  resolvedModel?: DTSModel;
  model?: Promise<DTSModel>;
  dependencies?: {
    textures: SceneAssets;
    pending: Promise<void>;
    priority: AssetLoadPriority;
  };
}
const shapeSourceCache = {};
const standaloneSources = new WeakMap<
  LoadingManager,
  Map<string, ShapeSource>
>();

function disposeModel(model: DTSModel): void {
  disposeDTSModel(model, getDTSRigidBatchSources(model.scene));
}

/** App resource resolution shared by React, prefetch, and ordinary loaders. */
export class ShapeLoader extends DTSLoader {
  private readonly assets: SceneAssets;
  private readonly sources: Map<string, ShapeSource>;

  constructor(manager?: LoadingManager) {
    super(manager);
    this.assets = getSceneAssets(this.manager);
    this.signal = this.assets.signal;
    if (this.assets === sharedSceneAssets) {
      let cache = standaloneSources.get(this.manager);
      if (!cache) standaloneSources.set(this.manager, (cache = new Map()));
      this.sources = cache;
    } else {
      this.sources = this.assets.cache<string, ShapeSource>(
        shapeSourceCache,
        (source) => {
          const model = source.resolvedModel;
          source.resolvedModel = undefined;
          if (model) disposeModel(model);
        },
      );
    }
    this.imageListResolver = () => null; // Atlases load progressively below.
    this.setSequenceResolver((url) =>
      shapeSequenceSources(decodeURIComponent(url.split("/").pop()!)).map(
        ({ path, name }) => ({ url: getUrlForPath(path), name }),
      ),
    );
    this.setTextureResolver((name, flags) => {
      return flags & DTSMaterialFlags.IflMaterial
        ? null
        : loadBitmapTextureInstance(
            () => [textureToUrl(name)],
            undefined,
            [],
            this.assets,
            dtsRequiresZeroBorderMipmaps(flags)
              ? undefined
              : { mipmaps: !(flags & DTSMaterialFlags.NoMipMap) },
          );
    });
  }
  private getSource(url: string): ShapeSource {
    this.assets.signal.throwIfAborted();
    let source = this.sources.get(url);
    if (!source) this.sources.set(url, (source = {}));
    return source;
  }

  private selectedUrl(url: string, peek: true): string | undefined;
  private selectedUrl(url: string, peek?: false): string | Promise<string>;
  private selectedUrl(url: string, peek = false) {
    if (peek && this.assets.disposed) return;
    const settings = settingsStore.getState();
    if (!isModernRendering(settings)) return url;
    const companion = modernShapeUrl(url);
    if (!companion) return url;
    const source = this.getSource(companion);
    source.nativeUrl = url;
    if (settings.modernTrees) return companion;
    if (source.treeFeature !== undefined)
      return source.treeFeature ? url : companion;
    if (!renderProfileUrl(url)) return companion;
    if (peek) return;
    return import("./assets/renderProfiles").then(
      async ({ loadRenderProfile }) => {
        const profile = await loadRenderProfile(url, this.assets);
        this.assets.signal.throwIfAborted();
        if (!profile) return url;
        source.treeFeature = profile.shapeFeature === "trees";
        return source.treeFeature ? url : companion;
      },
    );
  }
  override load(
    url: string,
    onLoad: (model: DTSModel) => void,
    onProgress?: Parameters<FileLoader["load"]>[2],
    onError?: (error: unknown) => void,
  ): void {
    const selected = this.selectedUrl(url);
    if (typeof selected !== "string") {
      void selected
        .then((path) =>
          this.loadSelected(url, path, onLoad, onProgress, onError),
        )
        .catch(onError ?? console.error);
    } else this.loadSelected(url, selected, onLoad, onProgress, onError);
  }
  private loadSelected(
    url: string,
    selected: string,
    onLoad: (model: DTSModel) => void,
    onProgress?: Parameters<FileLoader["load"]>[2],
    onError?: (error: unknown) => void,
  ) {
    const source = this.getSource(selected);
    if (!source.model) {
      source.model = new Promise<DTSModel>((resolve, reject) => {
        this.loadModel(url, selected, source, resolve, onProgress, reject);
      });
      void source.model.catch(() => {
        source.model = undefined;
      });
    }
    const fail = onError ?? console.error;
    void source.model.then((model) => {
      if (this.assets.disposed) fail(this.assets.signal.reason);
      else onLoad(model);
    }, fail);
  }

  override loadShapeData(
    url: string,
    onProgress?: Parameters<FileLoader["load"]>[2],
  ): Promise<DTSShapeData> {
    const selected = this.selectedUrl(url);
    return typeof selected === "string"
      ? this.loadSelectedData(selected, onProgress)
      : selected.then((path) => this.loadSelectedData(path, onProgress));
  }
  private loadSelectedData(
    selected: string,
    onProgress?: Parameters<FileLoader["load"]>[2],
  ) {
    const source = this.getSource(selected);
    if (!source.data) {
      const data = /\.glb(?:[?#]|$)/i.test(selected)
        ? import("./modern/companionShape")
            .then(({ loadCompanionShape }) =>
              loadCompanionShape(this.assets, selected),
            )
            .then((asset) => {
              source.companion = asset;
              if (asset.data) return asset.data;
              if (!source.nativeUrl)
                throw new Error(
                  "A standalone visual GLB needs a source shape for collision",
                );
              return super.loadShapeData(source.nativeUrl, onProgress);
            })
        : super.loadShapeData(selected, onProgress);
      source.data = data.then((data) => {
        this.assets.signal.throwIfAborted();
        source.parsed = data;
        return data;
      });
      void source.data.catch(() => {
        source.data = undefined;
      });
    }
    return source.data;
  }

  peekShapeData(url: string): DTSShapeData | undefined {
    return this.sources.get(this.selectedUrl(url, true) ?? "")?.parsed;
  }

  peekModel(url: string): DTSModel | undefined {
    return this.sources.get(this.selectedUrl(url, true) ?? "")?.resolvedModel;
  }

  /** Model readiness remains progressive. Prefetch can explicitly wait for
   * ordinary images and IFL atlases without blocking model consumers. */
  async loadDependencies(
    url: string,
    priority: AssetLoadPriority = "demand",
  ): Promise<void> {
    const selection = this.selectedUrl(url);
    const selected =
      typeof selection === "string" ? selection : await selection;
    const source = this.getSource(selected);
    const model = await new Promise<DTSModel>((resolve, reject) =>
      this.loadSelected(url, selected, resolve, undefined, reject),
    );
    await this.prepareDependencies(source, model, url, priority);
  }

  private prepareDependencies(
    source: ShapeSource,
    model: DTSModel,
    url: string,
    priority: AssetLoadPriority = "demand",
  ): Promise<void> {
    this.assets.signal.throwIfAborted();
    if (source.companion?.scene) return Promise.resolve();
    const textures = this.assets.textures;
    const current = source.dependencies;
    if (current?.textures === textures) {
      if (priority === "critical" && current.priority !== "critical") {
        current.priority = priority;
        for (const material of model.data.materials) {
          if (!(material.flags & DTSMaterialFlags.IflMaterial))
            promoteBitmapTexture(
              textureToUrl(material.name),
              textures,
              priority,
              !dtsRequiresZeroBorderMipmaps(material.flags),
            );
        }
        promoteShapeImageLists(model, textures);
      }
      return current.pending;
    }
    const pending = Promise.allSettled([
      ...model.data.materials
        .map((material, index) => ({ material, index }))
        .filter(
          ({ material }) => !(material.flags & DTSMaterialFlags.IflMaterial),
        )
        .map(({ material, index }) =>
          Promise.resolve()
            .then(() => {
              textures.signal.throwIfAborted();
              return loadBitmapTextureAsync(
                textureToUrl(material.name),
                textures,
                source.dependencies?.priority ?? priority,
                !dtsRequiresZeroBorderMipmaps(material.flags),
              );
            })
            .then((loaded) => {
              textures.signal.throwIfAborted();
              const texture = model.materials[index]?.map;
              // A failed texture is evicted from its source cache. A retry then
              // gets a new Source; repair the existing sampler shared by model
              // clones instead of leaving them bound to the failed placeholder.
              if (texture && !texture.image) {
                repairBitmapSource(texture.source, loaded);
                if (texture.source !== loaded.source) {
                  bindBitmapSamplerSource(texture, loaded);
                  markTextureSamplerUpdate(texture);
                }
              }
            }),
        ),
      loadShapeImageLists(model, textures, priority),
    ])
      .then((results) => {
        const failure = results.find((result) => result.status === "rejected");
        if (failure?.status === "rejected") throw failure.reason;
      })
      .catch((error: unknown) => {
        if (source.dependencies?.pending === pending)
          source.dependencies = undefined;
        throw error;
      });
    source.dependencies = { textures, pending, priority };
    void pending.catch((error) => {
      if (!textures.disposed)
        console.warn(`Failed to load shape textures for ${url}`, error);
    });
    return pending;
  }

  // A source selected by load() must finish in the same mode even after a toggle.
  protected override dataForModel(
    url: string,
    progress?: Parameters<FileLoader["load"]>[2],
  ) {
    return this.loadSelectedData(url, progress);
  }

  protected override buildModel(
    data: DTSShapeData,
    texture: DTSLoader["textureResolver"],
    url?: string,
  ) {
    const visual = url && this.sources.get(url)?.companion?.scene;
    return visual
      ? buildDTS(data, { companionScene: visual })
      : super.buildModel(data, texture, url);
  }

  private loadModel(
    url: string,
    selected: string,
    source: ShapeSource,
    onLoad: (model: DTSModel) => void,
    onProgress?: Parameters<FileLoader["load"]>[2],
    onError?: (error: unknown) => void,
  ): void {
    super.load(
      selected,
      (model) => {
        if (this.assets.disposed) {
          disposeModel(model);
          onError?.(this.assets.signal.reason);
          return;
        }
        source.resolvedModel = model;
        try {
          model.bakedTree = source.companion?.tree;
          model.bakedCollision = source.companion?.collision;
          batchDTSRigidMeshes(model.scene);
          model.scene.detailLevel = null;
          this.prepareDependencies(source, model, url);
          this.assets.signal.throwIfAborted();
          const name = decodeURIComponent(url.split("/").pop()!);
          registerShapeSequences(name, model.animations);
          registerGroundEffectShape(name, model, this.assets);
          registerShapeBounds(name, model.data.bounds);
          if (model.data.iflMaterials.length) {
            this.assets.onTexturesChanged(() =>
              this.prepareDependencies(source, model, url),
            );
          }
          onLoad(model);
        } catch (error) {
          if (source.resolvedModel === model) {
            source.resolvedModel = undefined;
            disposeModel(model);
          }
          onError?.(error);
        }
      },
      onProgress,
      onError,
    );
  }
}
