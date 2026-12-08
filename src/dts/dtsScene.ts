import { DTSPrimitiveFlags } from "./dtsTypes";
import { Mesh, type Object3D } from "three";
import {
  DTSObject,
  DTSShape,
  isDTSMesh,
  isDTSMeshBatch,
  type DTSMeshBinding,
} from "./dtsModel";

export function getDTSShape(object: Object3D): DTSShape | undefined {
  for (let node: Object3D | null = object; node; node = node.parent)
    if (node instanceof DTSShape) return node;
}
export function getDTSObject(object: Object3D): DTSObject | undefined {
  for (let node: Object3D | null = object; node; node = node.parent)
    if (node instanceof DTSObject) return node;
}

/** Visit current meshes and initialize lazy DTS parts before their first draw.
 * Register material processing before lighting or other material overrides. */
export function observeShapeMeshes(
  root: Object3D,
  initialize: (mesh: Mesh) => void,
): () => void {
  const unsubscribe: (() => void)[] = [];
  root.traverse((node) => {
    if (node instanceof DTSShape)
      unsubscribe.push(node.onMeshAdded(initialize));
    if (node instanceof Mesh) initialize(node);
  });
  return () => unsubscribe.forEach((stop) => stop());
}

/** Sorted meshes carry a complete shape material table. Only the slots referenced
 * by a primitive can draw, including primitives in currently hidden BSP branches. */
export function observeVisibleDTSMeshes(
  shape: DTSShape,
  visit: (
    mesh: Mesh,
    binding: DTSMeshBinding,
    slots: Set<number> | null,
  ) => void,
) {
  return observeShapeMeshes(shape, (mesh) => {
    const binding = isDTSMesh(mesh)
      ? mesh.binding
      : isDTSMeshBatch(mesh)
        ? mesh.bindings[0]
        : undefined;
    if (!binding?.detailIndices.some((i) => shape.data.details[i].size >= 0))
      return;
    const slots = Array.isArray(mesh.material)
      ? new Set(
          binding.source.primitives
            .filter((p) => !(p.material & DTSPrimitiveFlags.NoMaterial))
            .map((p) => p.material & DTSPrimitiveFlags.MaterialMask),
        )
      : null;
    visit(mesh, binding, slots);
  });
}
