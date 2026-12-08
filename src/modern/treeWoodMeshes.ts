import { Float16BufferAttribute, type BufferGeometry } from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import type { SceneAssets } from "../assets/sceneAssets";
import type { DTSMeshBinding, DTSStaticMeshBatch } from "../dts/dtsModel";
import type { TreeMeshParts } from "./treeMeshAssets";
import { treeMeshKey } from "./treeMeshKey";

/** Use the same decoded wood for both native draws and their rigid batch. */
export function treeWoodMesh(
  assets: SceneAssets,
  parts: TreeMeshParts,
  lod: number,
  binding: DTSMeshBinding,
  batch?: DTSStaticMeshBatch,
): BufferGeometry | undefined {
  if (!batch) return parts.get(treeMeshKey("wood", lod, [binding]));

  const key = treeMeshKey("wood", lod, batch.bindings);
  // Keep old all-in-one companions usable while the asset cache rolls over.
  const baked = parts.get(key);
  if (baked) return baked;

  const batches = assets.cache<TreeMeshParts, Map<string, BufferGeometry>>(
    treeWoodMesh,
    (geometries) => {
      for (const geometry of geometries.values()) geometry.dispose();
    },
  );
  let byKey = batches.get(parts);
  const shared = byKey?.get(key);
  if (shared) return shared;

  const sources = batch.bindings.map((part) =>
    parts.get(treeMeshKey("wood", lod, [part])),
  );
  if (sources.some((part) => !part)) return;
  const aligned = sources.map((source, i) =>
    source!.clone().applyMatrix4(batch.restTransforms[i]),
  );
  // Keep free branches ahead of the trunk with its material runs, as in the
  // old bake. Group offsets follow this same order.
  aligned.sort((a, b) => a.groups.length - b.groups.length);
  try {
    const merged = mergeGeometries(aligned);
    if (!merged?.index) return;

    // Three preserves the raw halves but merges them into plain attributes.
    for (const [name, source] of Object.entries(aligned[0].attributes)) {
      if (!(source instanceof Float16BufferAttribute)) continue;
      const { array, itemSize, normalized } = merged.getAttribute(name);
      merged.setAttribute(
        name,
        new Float16BufferAttribute(array, itemSize, normalized),
      );
    }

    if (aligned.some((part) => part.groups.length)) {
      let offset = 0;
      for (const part of aligned) {
        const count = part.index!.count;
        const groups = part.groups.length
          ? part.groups
          : [{ start: 0, count, materialIndex: 0 }];
        for (const group of groups) {
          const materialIndex = group.materialIndex ?? 0;
          const start = offset + group.start;
          const prior = merged.groups.at(-1);
          if (
            prior?.materialIndex === materialIndex &&
            prior.start + prior.count === start
          )
            prior.count += group.count;
          else merged.addGroup(start, group.count, materialIndex);
        }
        offset += count;
      }
    }
    merged.computeBoundingBox();
    merged.computeBoundingSphere();
    if (!byKey) batches.set(parts, (byKey = new Map()));
    byKey.set(key, merged);
    return merged;
  } finally {
    for (const part of aligned) part.dispose();
  }
}
