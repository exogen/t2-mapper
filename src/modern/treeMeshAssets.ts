import {
  BufferAttribute,
  BufferGeometry,
  DataUtils,
  Float16BufferAttribute,
  Group,
  Mesh,
  Points,
  type Material,
} from "three";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import { GLTFLoader, type GLTF } from "three/addons/loaders/GLTFLoader.js";
import type { TreeMeshParts } from "../dts/bakedStaticShape";
import { fiberAttributes } from "./treeVineFibers";

export type { TreeMeshParts };

const halfAttributes: Record<string, readonly [string, number]> = {
  _treecolor: ["color", 3],
  _leafdetail: ["leafDetail", 4],
  _bladewind: ["bladeWind", 2],
  ...Object.fromEntries(
    fiberAttributes.map(([name, semantic, type]) => [
      semantic.toLowerCase(),
      [name, Number(type.at(-1))],
    ]),
  ),
};

function unpackAttributes(
  first: BufferGeometry,
  halfNormals: boolean,
  key: string,
) {
  const part = new BufferGeometry();
  for (const [name, attribute] of Object.entries(first.attributes)) {
    const target = halfAttributes[name];
    if (target) {
      const [name, size] = target;
      if (
        !(attribute.array instanceof Uint16Array) ||
        attribute.normalized ||
        attribute.itemSize !== size
      )
        throw new Error(`Invalid ${name} attribute in tree mesh ${key}`);
      const half = new Float16BufferAttribute(attribute.count * size, size);
      for (let vertex = 0; vertex < attribute.count; vertex++) {
        for (let component = 0; component < size; component++)
          half.array[vertex * size + component] = attribute.getComponent(
            vertex,
            component,
          );
      }
      part.setAttribute(name, half);
    } else if (name === "normal" && halfNormals) {
      const half = new Float16BufferAttribute(attribute.count * 3, 3);
      for (let vertex = 0; vertex < attribute.count; vertex++) {
        for (let component = 0; component < 3; component++)
          half.array[vertex * 3 + component] = DataUtils.toHalfFloat(
            attribute.getComponent(vertex, component),
          );
      }
      part.setAttribute(name, half);
    } else {
      part.setAttribute(name, attribute);
    }
  }
  part.boundingBox = first.boundingBox?.clone() ?? null;
  part.boundingSphere = first.boundingSphere?.clone() ?? null;
  return part;
}

function treePartGeometry(
  primitives: readonly Mesh[],
  grouped: boolean,
  halfNormals: boolean,
  key: string,
) {
  const first = primitives[0]?.geometry;
  const position = first?.getAttribute("position");
  if (
    !first ||
    !position ||
    !first.hasAttribute("normal") ||
    !first.hasAttribute("uv")
  )
    throw new Error(`Incomplete tree mesh ${key}`);
  if (!grouped && primitives.length !== 1)
    throw new Error(`Unexpected primitive groups in tree mesh ${key}`);

  const part = unpackAttributes(first, halfNormals, key);

  // The baker references the same vertex accessors in every primitive. Stack
  // only the index runs so the DTS material table keeps its native slot numbers.
  const indices = primitives.map(({ geometry, material }) => {
    if (geometry !== first) {
      for (const [name, attribute] of Object.entries(first.attributes)) {
        if (geometry.getAttribute(name) !== attribute)
          throw new Error(`Unshared vertex accessors in tree mesh ${key}`);
      }
    }
    const index = geometry.index;
    const slot: unknown = (material as Material).userData.treeMaterial;
    if (
      !index ||
      index.count % 3 ||
      (grouped &&
        (typeof slot !== "number" || !Number.isInteger(slot) || slot < 0))
    )
      throw new Error(`Invalid indexed primitive in tree mesh ${key}`);
    return { index, slot: slot as number };
  });
  if (indices.length === 1) {
    const [{ index, slot }] = indices;
    part.setIndex(index);
    if (grouped) part.addGroup(0, index.count, slot);
  } else {
    const count = indices.reduce((count, { index }) => count + index.count, 0);
    const combined =
      position.count > 65535 ? new Uint32Array(count) : new Uint16Array(count);
    let offset = 0;
    for (const { index, slot } of indices) {
      combined.set(index.array, offset);
      part.addGroup(offset, index.count, slot);
      offset += index.count;
    }
    part.setIndex(new BufferAttribute(combined, 1));
  }
  return part;
}

function disposeTreeMeshes(parts: TreeMeshParts | undefined) {
  if (parts) for (const geometry of new Set(parts.values())) geometry.dispose();
}

/** Decode the baked pieces into the buffer layouts used by the tree shaders. */
export async function decodeTreeMeshGlb(
  bytes: ArrayBuffer,
): Promise<TreeMeshParts> {
  return decodeTreeParts(await parseGlb(bytes));
}

function parseGlb(bytes: ArrayBuffer) {
  return new GLTFLoader()
    .setMeshoptDecoder(MeshoptDecoder)
    .parseAsync(bytes, "");
}

export function decodeTreeParts({ scenes, parser }: GLTF): TreeMeshParts {
  const parts = new Map<string, BufferGeometry>();
  const sharedMeshes = new Map<string, BufferGeometry>();
  // GLTFLoader reduces its node associations to one loaded scene. Use the
  // original node references for sharing across the separate LOD scenes.
  const meshByPart = new Map<string, number>();
  const definitions = parser.json.nodes as Array<{
    mesh?: number;
    extras?: { treePart?: string };
  }>;
  for (const { mesh, extras } of definitions)
    if (typeof mesh === "number" && typeof extras?.treePart === "string")
      meshByPart.set(extras.treePart, mesh);
  const gltfGeometries = new Set<BufferGeometry>();
  const gltfMaterials = new Set<Material>();
  const partNodes = new Set<Group | Mesh | Points>();
  for (const scene of scenes) {
    scene.traverse((node) => {
      if (
        (node instanceof Group ||
          node instanceof Mesh ||
          node instanceof Points) &&
        Object.hasOwn(node.userData, "treePart")
      )
        partNodes.add(node);
      if (!(node instanceof Mesh || node instanceof Points)) return;
      gltfGeometries.add(node.geometry);
      for (const material of Array.isArray(node.material)
        ? node.material
        : [node.material])
        gltfMaterials.add(material);
    });
  }
  try {
    for (const node of partNodes) {
      const key: unknown = node.userData.treePart;
      const grouped: unknown = node.userData.treeGrouped;
      if (
        typeof key !== "string" ||
        typeof grouped !== "boolean" ||
        parts.has(key)
      )
        throw new Error("Invalid baked tree mesh part");
      const points = node instanceof Points && key.startsWith("fibers_");
      const halfNormals = node.userData.treeHalfNormals === true;
      const mesh = meshByPart.get(key);
      const layout =
        mesh === undefined
          ? undefined
          : `${mesh}:${grouped}:${halfNormals}:${points}`;
      const shared =
        layout === undefined ? undefined : sharedMeshes.get(layout);
      if (shared) {
        parts.set(key, shared);
        continue;
      }

      let geometry: BufferGeometry;
      if (points) {
        const position = node.geometry.getAttribute("position");
        if (
          grouped ||
          !position?.count ||
          fiberAttributes.some(
            ([, semantic]) =>
              node.geometry.getAttribute(semantic.toLowerCase())?.count !==
              position.count,
          )
        )
          throw new Error(`Invalid vine fibers in tree mesh ${key}`);
        geometry = unpackAttributes(node.geometry, false, key);
      } else {
        const primitives =
          node instanceof Mesh
            ? [node]
            : node instanceof Group
              ? node.children
              : [];
        if (!primitives.every((value): value is Mesh => value instanceof Mesh))
          throw new Error(`Invalid primitives in tree mesh ${key}`);
        geometry = treePartGeometry(primitives, grouped, halfNormals, key);
      }
      if (layout !== undefined) sharedMeshes.set(layout, geometry);
      parts.set(key, geometry);
    }
    if (!parts.size) throw new Error("Baked tree has no mesh parts");
    return parts;
  } catch (error) {
    disposeTreeMeshes(parts);
    throw error;
  } finally {
    for (const geometry of gltfGeometries) geometry.dispose();
    for (const material of gltfMaterials) material.dispose();
  }
}
