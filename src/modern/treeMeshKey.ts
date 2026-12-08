import type { DTSMeshBinding } from "../dts/dtsModel";

type TreeMeshRole =
  "wood" | "crown" | "plant" | "fork-wood" | "fork-leaves" | "fibers";

/** The baked part uses the native draw's local frame. For a rigid batch, the
 * ordered list of objects identifies both the batch and its baked frame. */
export function treeMeshKey(
  role: TreeMeshRole,
  lod: number,
  bindings: readonly DTSMeshBinding[],
): string {
  return `${role}_${lod}_${bindings.map((binding) => binding.objectIndex).join("_")}`;
}
