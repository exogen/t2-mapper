import {
  DefaultLoadingManager,
  Mesh,
  Texture,
  type Group,
  type Material,
  type BufferGeometry,
} from "three";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import { GLTFLoader, type GLTF } from "three/addons/loaders/GLTFLoader.js";
import { loadQueuedImage } from "../assets/imageLoading";
import type { SceneAssets } from "../assets/sceneAssets";
import {
  decodeStaticShapeData,
  type BakedTreeShape,
} from "../dts/bakedStaticShape";
import {
  decodeBakedShapeCollision,
  disposeBakedShapeCollision,
  type BakedShapeCollision,
} from "../dts/dtsBakedCollision";
import { exactResourceUrl, RESOURCE_ROOT_URL } from "../loaders";
import { STATIC_SHAPE_BAKE_VERSION } from "../resourcePaths";
import type { DTSShapeData } from "../dts/dtsTypes";

export type CompanionShape =
  | {
      tree: BakedTreeShape;
      scene?: never;
      data: DTSShapeData;
      collision: BakedShapeCollision;
    }
  | {
      scene: Group;
      scenes: readonly Group[];
      tree?: never;
      data?: DTSShapeData;
      collision?: BakedShapeCollision;
    };

function disposeScenes(scenes: readonly Group[]) {
  const geometry = new Set<BufferGeometry>(),
    materials = new Set<Material>(),
    maps = new Set<Texture>();
  for (const scene of scenes)
    scene.traverse((node) => {
      if (!(node instanceof Mesh)) return;
      geometry.add(node.geometry);
      for (const material of Array.isArray(node.material)
        ? node.material
        : [node.material])
        materials.add(material);
    });
  for (const m of materials) {
    for (const property of Object.values(m))
      if (property instanceof Texture) maps.add(property);
    m.dispose();
  }
  for (const g of geometry) g.dispose();
  for (const t of maps) t.dispose();
}
async function decode(gltf: GLTF): Promise<CompanionShape> {
  const extras = gltf.parser.json.extras;
  let data: DTSShapeData | undefined;
  let collision: BakedShapeCollision | undefined;
  let treePartsOwnScenes = false;
  try {
    collision = decodeBakedShapeCollision(extras?.shapeCollision);
    if (extras?.staticShape) {
      const { version, bufferView } = extras.staticShape;
      if (
        version !== STATIC_SHAPE_BAKE_VERSION ||
        !Number.isInteger(bufferView)
      )
        throw new Error("Unsupported static shape data");
      data = decodeStaticShapeData(
        new Uint8Array(
          await gltf.parser.getDependency("bufferView", bufferView),
        ),
      );
      if (!collision) throw new Error("Missing baked shape colliders");
    }
    const tree = gltf.parser.json.nodes?.some(
      (node: { extras?: { treePart?: string } }) =>
        typeof node.extras?.treePart === "string",
    );
    if (tree) {
      if (!data || !collision)
        throw new Error("Missing baked tree placement or collision");
      if (extras?.treeGrowth) {
        const { setTreeGrowth } = await import("./treeGrowth");
        setTreeGrowth(data, extras.treeGrowth);
      }
      const { decodeTreeParts } = await import("./treeMeshAssets");
      treePartsOwnScenes = true;
      const parts = decodeTreeParts(gltf);
      return { tree: { parts, data, collision }, data, collision };
    }
    gltf.scene.traverse((node) => {
      if (node instanceof Mesh) node.userData.companionMesh = true;
    });
    return { scene: gltf.scene, scenes: gltf.scenes, data, collision };
  } catch (error) {
    if (collision) disposeBakedShapeCollision(collision);
    if (!treePartsOwnScenes) disposeScenes(gltf.scenes);
    throw error;
  }
}
function dispose(asset: CompanionShape) {
  if (asset.tree)
    for (const g of new Set(asset.tree.parts.values())) g.dispose();
  else disposeScenes(asset.scenes);
  if (asset.collision) disposeBakedShapeCollision(asset.collision);
}

/** Resolve external buffers and images beside the model, retaining the archive and on-disk casing. */
function resolveExternalUri(modelUrl: string, uri: string) {
  const page = globalThis.location?.href ?? "http://localhost/";
  const root = new URL(RESOURCE_ROOT_URL, page);
  const file = new URL(uri, new URL(modelUrl, page));
  if (file.origin === root.origin && file.pathname.startsWith(root.pathname)) {
    const path = decodeURIComponent(file.pathname.slice(root.pathname.length));
    const resolved = exactResourceUrl(path);
    if (resolved) return resolved;
  }
  throw new Error("Missing glTF dependency in the asset manifest: " + uri);
}

/** A normal glTF scene needs no tree metadata. Complete bakes also supply native placement and collision. */
export function loadCompanionShape(
  assets: SceneAssets,
  url: string,
): Promise<CompanionShape> {
  if (assets.disposed) return Promise.reject(assets.signal.reason);
  const cache = assets.cache<string, Promise<CompanionShape>>(
    loadCompanionShape,
    (pending) => {
      void pending.then(dispose, () => {});
    },
  );
  const cached = cache.get(url);
  if (cached) return cached;
  const { signal } = assets;
  const pending = loadQueuedImage(
    url,
    async () => {
      const response = await fetch(DefaultLoadingManager.resolveURL(url), {
        signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const bytes = await response.arrayBuffer();
      signal.throwIfAborted();
      const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
      // Geometry-only companions never request the Basis library or workers.
      loader.register((parser) => ({
        name: "CompanionResources",
        beforeRoot: async () => {
          for (const resource of [
            ...(parser.json.buffers ?? []),
            ...(parser.json.images ?? []),
          ]) {
            if (resource.uri && !/^data:/i.test(resource.uri))
              resource.uri = resolveExternalUri(url, resource.uri);
          }
          if (!parser.json.extensionsUsed?.includes("KHR_texture_basisu"))
            return;
          const { gltfTextureDecoder } =
            await import("../assets/compressedTextures");
          signal.throwIfAborted();
          parser.options.ktx2Loader = await gltfTextureDecoder(assets, parsing);
        },
      }));
      const parsing = loader.parseAsync(bytes, "");
      const asset = await decode(await parsing);
      if (signal.aborted) {
        dispose(asset);
        signal.throwIfAborted();
      }
      return asset;
    },
    { signal },
  ).catch((error) => {
    cache.delete(url);
    throw error;
  });
  cache.set(url, pending);
  return pending;
}
