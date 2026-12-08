import {
  Mesh,
  type MeshBasicMaterial,
  type MeshStandardMaterial,
  Vector2,
  Vector4,
  type BufferGeometry,
} from "three";
import type { DIFMaterial, DIFMesh } from "../dif/difLoader";
import { transparentTexture } from "../textureUtils";
import type { InteriorContactUniforms } from "./interiorContactShader";

const emptyContactBounds = new Vector4();
const emptyContactHeights = new Vector2();

/** The mesh borrows its geometry and maps from the DIF asset and lighting
 * instance. Only the replacement material belongs to this surface. */
export function createInteriorSurface(
  node: DIFMesh,
  source: DIFMaterial,
  rockEdgeSlots = () => -1,
) {
  const mesh = new Mesh<
    BufferGeometry,
    DIFMaterial | MeshStandardMaterial | MeshBasicMaterial
  >(node.geometry, source);
  mesh.castShadow = mesh.receiveShadow = true;
  let physical: MeshStandardMaterial | undefined;
  let syncPhysicalMaps: (() => void) | undefined;
  let terrainContact: InteriorContactUniforms | undefined;
  let smoothNormals = node.geometry.hasAttribute("difSmoothNormal");
  let previousEdgeSlots = rockEdgeSlots();
  // Preserve the shader uniforms' identities when a completed bake replaces
  // the patch or Three reuses an already compiled variant after a toggle.
  const contactUniforms: InteriorContactUniforms = {
    interiorContactMap: {
      get value() {
        return terrainContact?.interiorContactMap.value ?? transparentTexture;
      },
    },
    interiorContactBounds: {
      get value() {
        return (
          terrainContact?.interiorContactBounds.value ?? emptyContactBounds
        );
      },
    },
    interiorContactHeights: {
      get value() {
        return (
          terrainContact?.interiorContactHeights.value ?? emptyContactHeights
        );
      },
    },
    interiorContactLit: {
      get value() {
        return terrainContact?.interiorContactLit?.value ?? 0;
      },
    },
  };

  return {
    node,
    material: source,
    mesh,
    rockEdgeSlots,
    contactUniforms,
    hasSmoothNormals: () => smoothNormals,
    hasTerrainContact: () => !!terrainContact,
    attachPhysical(
      material: MeshStandardMaterial,
      syncMaps: () => void,
      detach?: () => void,
    ) {
      physical = material;
      syncPhysicalMaps = syncMaps;
      mesh.material = material;
      return () => {
        if (physical === material) {
          physical = undefined;
          syncPhysicalMaps = undefined;
          mesh.material = source;
          detach?.();
        }
        material.dispose();
      };
    },
    setTerrainContact(next: InteriorContactUniforms | undefined) {
      if (terrainContact === next) return;
      const changedVariant = Boolean(terrainContact) !== Boolean(next);
      terrainContact = next;
      if (physical && changedVariant) physical.needsUpdate = true;
    },
    syncMaps() {
      syncPhysicalMaps?.();
    },
    syncSmoothing() {
      const next = node.geometry.hasAttribute("difSmoothNormal"),
        slots = rockEdgeSlots();
      if (smoothNormals === next && slots === previousEdgeSlots) return;
      smoothNormals = next;
      previousEdgeSlots = slots;
      if (physical) physical.needsUpdate = true;
    },
    setPhysicalDebug(debug: boolean) {
      if (!physical || physical.defines?.DEBUG_MODE === Number(debug)) return;
      physical.defines = { ...physical.defines, DEBUG_MODE: Number(debug) };
      physical.needsUpdate = true;
    },
  };
}

export type InteriorSurface = ReturnType<typeof createInteriorSurface>;
