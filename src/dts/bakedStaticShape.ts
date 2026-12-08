import { inflateSync } from "three/addons/libs/fflate.module.js";
import type { BufferGeometry } from "three";
import { createDTSShapeData } from "./dts";
import type { BakedShapeCollision } from "./dtsBakedCollision";
import { DTSMeshType, type DTSMeshData, type DTSShapeData } from "./dtsTypes";

const arrayTypes = {
  Float32Array,
  Int16Array,
  Int32Array,
  Uint8Array,
  Uint16Array,
  Uint32Array,
};

export type TreeMeshParts = ReadonlyMap<string, BufferGeometry>;

export interface BakedTreeShape {
  parts: TreeMeshParts;
  data: DTSShapeData;
  collision: BakedShapeCollision;
}

export type ShapeRecipe = Pick<
  DTSShapeData,
  | "version"
  | "radius"
  | "tubeRadius"
  | "center"
  | "bounds"
  | "smallestVisibleSize"
  | "smallestVisibleDetail"
  | "names"
  | "nodes"
  | "objects"
  | "details"
  | "subShapes"
  | "materials"
  | "objectStates"
  | "defaultTranslations"
  | "defaultRotations"
> & { meshes: (DTSMeshData | null)[] };

export function decodeStaticShapeData(bytes: Uint8Array): DTSShapeData {
  const recipe = JSON.parse(
    new TextDecoder().decode(inflateSync(bytes)),
    (_key, value: unknown) => {
      if (
        typeof value !== "object" ||
        !value ||
        !("array" in value) ||
        !("bytes" in value)
      )
        return value;
      const { array, bytes } = value;
      if (
        typeof array !== "string" ||
        !Object.hasOwn(arrayTypes, array) ||
        typeof bytes !== "string"
      )
        throw new Error("Invalid static shape array");
      const Constructor = arrayTypes[array as keyof typeof arrayTypes];
      return new Constructor(
        Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0)).buffer,
      );
    },
  ) as ShapeRecipe;
  // A null mesh has no drawable branch and its slot still preserves the
  // original object/LOD indexing used by fallback materials and ground fits.
  const empty = { type: DTSMeshType.Null } as DTSMeshData;
  return {
    ...createDTSShapeData(recipe.version, 0),
    ...recipe,
    meshes: recipe.meshes.map((mesh) => mesh ?? empty),
  };
}
