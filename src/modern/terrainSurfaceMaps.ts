export * as reliefShader from "./terrainReliefShader";
import { DataArrayTexture, type Texture } from "three";
import { createStore, type StoreApi } from "zustand/vanilla";
import { reaction } from "../engine/storeReaction";
import { loadHtmlTexture } from "../assets/htmlTextures";
import { loadHtmlImage, loadQueuedImage } from "../assets/imageLoading";
import {
  optionalTextureUrl,
  surfaceImageFallback,
  surfaceMapUrl,
} from "../loaders";
import { createLogger } from "../logger";
import { setupTexture } from "../textureUtils";
import {
  retainGpuResource,
  shareSceneBinding,
} from "../engine/sharedGpuResources";
import type { GameEngine } from "../engine/gameEngine";
import {
  firstTerrainDetailSlice,
  mossyDirtSlice,
  terrainBaseSliceCount,
  terrainGroupCount,
  terrainHeightSlice,
  terrainProminenceSlice,
  terrainSurfaceLayerCount,
  type TerrainCompanionSlices,
  type TerrainSurfaceMaps,
} from "./terrainSurfaceLayout";

const log = createLogger("TerrainSurfaceMaps");

const diskLayers = terrainSurfaceLayerCount + 6 + 2; // Pigment pages, soil masks and detail depths.

/** Move each mask and depth to the UV scale where it will be filtered. */
export function unpackTerrainSurfacePixels(
  data: Uint8ClampedArray,
  size: number,
  paintMasks: Uint8Array,
) {
  const tileBytes = size * size * 4;
  const baseBytes = terrainBaseSliceCount * tileBytes;
  for (let offset = 0; offset < baseBytes; offset += 4) {
    const fineBlue = baseBytes + offset + 2;
    const masks = data[fineBlue];
    data[offset + 3] = (masks >> 4) * 17;
    data[fineBlue] = Math.round(255 * ((masks & 15) / 15) ** 2);
  }
  const pageBytes = 9 * tileBytes;
  const scoreOffset = terrainProminenceSlice * tileBytes;
  const low = terrainHeightSlice * tileBytes,
    high = low + pageBytes;
  for (let page = 0; page < 9; page++) {
    const score = scoreOffset + Math.floor(page / 3) * tileBytes + (page % 3);
    const dst = page * tileBytes + 3;
    for (let i = 0; i < tileBytes; i += 4) {
      data[low + dst + i] = data[score + 3 * tileBytes + i]; // soil
      data[high + dst + i] = data[score + i]; // grass
    }
  }
  const auxiliary = tileBytes * (diskLayers - 2);
  const detailDepths = auxiliary + tileBytes;
  const fineDirt = baseBytes + mossyDirtSlice * tileBytes;
  const gainOffset = scoreOffset + 6 * tileBytes;
  const details = gainOffset + terrainGroupCount * tileBytes;
  for (let i = 0; i < tileBytes; i += 4) {
    data[fineDirt + i + 3] = data[auxiliary + i];
    const faults = data[auxiliary + i + 1];
    data[gainOffset + i + 3] = (faults >> 4) * 17; // mossy dirt
    data[gainOffset + tileBytes + i + 3] = (faults & 15) * 17; // light rock
    for (let d = 0; d < terrainSurfaceLayerCount - firstTerrainDetailSlice; d++)
      data[details + d * tileBytes + i + 3] = data[detailDepths + i + d];
  }
  data.copyWithin(scoreOffset, gainOffset, auxiliary);
  // Reuse the discarded disk pages for the mission masks. The full
  // six-paint material can then bind both the relief and masks on one unit.
  const maskOffset = terrainSurfaceLayerCount * tileBytes;
  const layers = new Uint8Array(
    data.buffer,
    data.byteOffset,
    maskOffset + paintMasks.byteLength,
  );
  layers.set(paintMasks, maskOffset);
  return layers;
}

function stockSurfacePixels(image: HTMLImageElement, masks: Uint8Array) {
  const size = 256,
    rows = 8;
  const columns = Math.ceil(diskLayers / rows);
  if (
    image.naturalWidth !== size * columns ||
    image.naturalHeight !== size * rows
  ) {
    throw new Error("Unexpected stock terrain surface map dimensions");
  }
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Could not read terrain surface map pixels");
  context.drawImage(image, 0, 0);
  const tileBytes = size * size * 4;
  const data = new Uint8ClampedArray(tileBytes * diskLayers);
  for (let column = 0; column < columns; column++) {
    const first = column * rows,
      count = Math.min(rows, diskLayers - first);
    data.set(
      context.getImageData(column * size, 0, size, count * size).data,
      first * tileBytes,
    );
  }
  // Keep the atlas opaque so canvas decoding never premultiplies the slopes.
  // Unpack both masks before filtering: coverage follows the stock albedo UV,
  // and diffuse sky occlusion follows the two-metre swatch of fine relief.
  // Each slice wraps and generates its own mip chain, including at grazing
  // angles. The broad and close-up maps share one fragment texture unit.
  return unpackTerrainSurfacePixels(data, size, masks);
}

export function bindTerrainSurfaceMaps(
  engine: GameEngine,
  albedoUrls: readonly string[],
  slices: readonly number[],
  masks: DataArrayTexture,
  useStock: boolean,
  physical: boolean,
  apply: (maps: TerrainSurfaceMaps | null) => void,
) {
  const stockAtlas =
    useStock && optionalTextureUrl("textures/terrain/lush-surfaces.webp");
  // The auxiliary tiles moved when the HD detail slice was removed.
  const stockUrl = stockAtlas ? `${stockAtlas}?layout=2` : undefined;
  const urls = albedoUrls.map((url) => {
    const orm = surfaceMapUrl(url, "orm");
    return {
      normal: surfaceMapUrl(url, "normal"),
      orm: orm ?? (physical ? surfaceMapUrl(url, "roughness") : undefined),
      roughnessOnly: !orm,
    };
  });
  if (!stockUrl && !urls.some(({ normal, orm }) => normal || orm)) return;
  return engine.prepareWithHost(
    async (_, signal) => {
      const pending = new Map<
        string,
        Promise<HTMLImageElement | HTMLCanvasElement | undefined>
      >();
      const load = (url: string | undefined) => {
        if (!url) return;
        let image = pending.get(url);
        if (!image) {
          const raster = /\.ktx2$/i.test(url) ? surfaceImageFallback(url) : url;
          image = (
            raster
              ? loadQueuedImage(raster, () => loadHtmlImage(raster, signal), {
                  signal,
                })
              : import("../assets/compressedTextures").then((m) =>
                  m.loadKtx2Canvas(url, engine.sceneAssets),
                )
          ).catch((error: unknown) => {
            if (!signal.aborted)
              log.warn("Failed to load terrain map %s: %o", url, error);
            return undefined;
          });
          pending.set(url, image);
        }
        return image;
      };
      const [stock, companions] = await Promise.all([
        load(stockUrl),
        Promise.all(
          urls.map(async ({ normal, orm, roughnessOnly }) => {
            const [normalImage, ormImage] = await Promise.all([
              load(normal),
              load(orm),
            ]);
            return { normal: normalImage, orm: ormImage, roughnessOnly };
          }),
        ),
      ]);
      return { stock, companions };
    },
    ({ stock, companions }, { renderer }) => {
      const { data, width, height } = masks.image;
      const stockPixels = stock
        ? stockSurfacePixels(stock as HTMLImageElement, data as Uint8Array)
        : undefined;
      const base = stockPixels ?? new Uint8Array(data as Uint8Array);
      const tileBytes = width * height * 4;
      const extraLayers = companions.reduce(
        (layers, { normal, orm }) => layers + Number(!!normal) + Number(!!orm),
        0,
      );
      if (!stock && !extraLayers) return;

      let layers = base;
      let companion: TerrainCompanionSlices[] | undefined;
      if (extraLayers) {
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext("2d");
        if (!context)
          throw new Error("Could not read terrain companion pixels");
        layers = new Uint8Array(base.byteLength + extraLayers * tileBytes);
        layers.set(base);
        let nextSlice = base.byteLength / tileBytes;
        const append = (
          image: HTMLImageElement | HTMLCanvasElement | undefined,
          roughnessOnly = false,
        ) => {
          if (!image) return;
          context.clearRect(0, 0, width, height);
          context.drawImage(image, 0, 0, width, height);
          const pixels = context.getImageData(0, 0, width, height).data;
          if (roughnessOnly) {
            for (let i = 0; i < pixels.length; i += 4) {
              pixels[i + 1] = pixels[i];
              pixels[i] = 255;
              pixels[i + 2] = 0;
            }
          }
          layers.set(pixels, nextSlice * tileBytes);
          return nextSlice++;
        };
        companion = companions.map(({ normal, orm, roughnessOnly }) => ({
          normal: append(normal),
          orm: append(orm, roughnessOnly),
        }));
      }
      const texture = setupTexture(
        new DataArrayTexture(
          layers,
          width,
          height,
          layers.byteLength / tileBytes,
        ),
        {
          noColorSpace: true,
          anisotropy: renderer.capabilities.getMaxAnisotropy(),
        },
      );
      apply({
        texture,
        slices: slices.map((slice, index) => {
          const maps = companion?.[index];
          return maps?.normal !== undefined || maps?.orm !== undefined
            ? -1
            : slice;
        }),
        stock: !!stockPixels,
        companion,
      });
      return () => {
        apply(null);
        texture.dispose();
      };
    },
    (error) => log.warn("Failed to load stock terrain surface maps: %o", error),
  );
}

const macroTerrainAsset = "textures/terrain/macro-normal.webp";
const macroRockAsset = "textures/terrain/rock-macro-normal.webp";

const macroStores = new WeakMap<
  GameEngine["sceneAssets"],
  StoreApi<Texture | null>
>();
function terrainMacroStore(engine: GameEngine) {
  const scene = engine.sceneAssets;
  let store = macroStores.get(scene);
  if (!store) {
    store = createStore<Texture | null>(() => null);
    macroStores.set(scene, store);
  }
  return store;
}

function prepareMacroNormal(
  engine: GameEngine,
  path: string,
  publish: (map: Texture | undefined) => void,
) {
  const getUrls = () => {
    const url = optionalTextureUrl(path);
    return url ? [url] : [];
  };
  return engine.prepareTextureWithHost(
    (_host, _signal, textures) => {
      const [url] = getUrls();
      if (url) return loadHtmlTexture(url, textures);
    },
    (map, { renderer }) => {
      if (!map) return;
      const anisotropy = renderer.capabilities.getMaxAnisotropy();
      if (map.flipY || map.anisotropy !== anisotropy)
        setupTexture(map, { noColorSpace: true, anisotropy });
      const release = retainGpuResource(map);
      publish(map);
      return () => {
        publish(undefined);
        release();
      };
    },
    (error) => log.warn("Failed to load macro normal %s: %o", path, error),
    getUrls,
  );
}

/** Publish the terrain's actual live texture so props can borrow its mip chain. */
export function bindTerrainMacroNormal(
  engine: GameEngine,
  apply: (map: Texture | null) => void,
) {
  const store = terrainMacroStore(engine);
  return shareSceneBinding<Texture>(
    engine.sceneAssets,
    bindTerrainMacroNormal,
    macroTerrainAsset,
    (publish) =>
      prepareMacroNormal(engine, macroTerrainAsset, (map) => {
        store.setState(map ?? null, true);
        publish(map);
      }),
    (map) => apply(map ?? null),
  );
}

/** All placements share one active macro. The compact image is the same scan
 * low-pass filtered to the finest mip the rock shader actually samples. */
export function bindRockMacroNormal(
  engine: GameEngine,
  apply: (map: Texture | null) => void,
) {
  const store = terrainMacroStore(engine);
  return shareSceneBinding<Texture>(
    engine.sceneAssets,
    bindRockMacroNormal,
    macroRockAsset,
    (publish) =>
      reaction(
        store,
        (map) => map,
        (map) => {
          if (!map) return prepareMacroNormal(engine, macroRockAsset, publish);
          publish(map);
          return () => publish(undefined);
        },
      ),
    (map) => apply(map ?? null),
  );
}
